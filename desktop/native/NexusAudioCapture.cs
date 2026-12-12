// Nexus masaüstü: uygulama bazlı ses yakalama yardımcısı (Windows 10 2004+ / Windows 11).
//
// Electron'un "loopback" sistem sesi yakalaması Nexus'un kendi çaldığı sesi (görüşmedeki
// konuşmaları) de yakalar; yayını izleyenler kendi seslerini yankı olarak duyar. Windows'un
// process loopback API'si bunu çözer:
//
//   NexusAudioCapture.exe exclude <pid>   tüm sistem sesi, <pid> süreç ağacı HARİÇ (tüm ekran)
//   NexusAudioCapture.exe include <pid>   yalnız <pid> süreç ağacının sesi
//   NexusAudioCapture.exe window  <hwnd>  yalnız o pencerenin uygulamasının sesi
//
// Çıktı: stdout'a 48 kHz, 2 kanal, 16 bit PCM (little-endian, interleaved). stdin kapanınca
// (Nexus kapandığında) kendini sonlandırır. Hata durumunda stderr'e yazar ve 1 ile çıkar.
//
// Derleme (Windows'ta hazır gelen .NET Framework derleyicisiyle): scripts/build-audio-capture.ps1

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace Nexus.AudioCapture
{
    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint bufferSize);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr pFormat, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr deviceFormat);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint framesToRead, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint framesRead);
        [PreserveSig] int GetNextPacketSize(out uint framesInNextPacket);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    // Tamamlama geri çağrısı farklı bir iş parçacığından gelir; nesne "agile" olmalıdır.
    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAgileObject
    {
    }

    [ComVisible(true)]
    internal sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public int Result = -1;
        public object Client;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try
            {
                int hr;
                object client;
                operation.GetActivateResult(out hr, out client);
                Result = hr;
                Client = client;
            }
            catch (Exception error)
            {
                Result = Marshal.GetHRForException(error);
            }
            finally
            {
                Done.Set();
            }
        }
    }

    internal static class Program
    {
        private const string ProcessLoopbackPath = "VAD\\Process_Loopback";
        private const ushort VT_BLOB = 65;
        private const int ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
        private const int LOOPBACK_MODE_INCLUDE = 0;
        private const int LOOPBACK_MODE_EXCLUDE = 1;
        private const uint STREAMFLAGS_LOOPBACK = 0x00020000;
        private const uint STREAMFLAGS_EVENTCALLBACK = 0x00040000;
        private const uint STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
        private const uint STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
        private const uint BUFFERFLAGS_SILENT = 0x2;
        private const int SAMPLE_RATE = 48000;
        private const int CHANNELS = 2;
        private const int BYTES_PER_FRAME = 4;

        [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
        private static extern void ActivateAudioInterfaceAsync(
            [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
            IntPtr activationParams,
            IActivateAudioInterfaceCompletionHandler completionHandler,
            out IActivateAudioInterfaceAsyncOperation activationOperation);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

        [MTAThread]
        private static int Main(string[] args)
        {
            try
            {
                return Run(args);
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("NEXUS_AUDIO_ERROR " + error.Message);
                return 1;
            }
        }

        private static int Run(string[] args)
        {
            if (args.Length != 2)
            {
                Console.Error.WriteLine("Kullanım: NexusAudioCapture.exe exclude|include <pid> | window <hwnd>");
                return 2;
            }

            uint targetPid;
            int mode;
            long value;
            if (!long.TryParse(args[1], out value) || value <= 0)
            {
                Console.Error.WriteLine("NEXUS_AUDIO_ERROR Geçersiz hedef.");
                return 2;
            }
            if (args[0] == "window")
            {
                GetWindowThreadProcessId(new IntPtr(value), out targetPid);
                if (targetPid == 0)
                {
                    Console.Error.WriteLine("NEXUS_AUDIO_ERROR Pencere bulunamadı.");
                    return 1;
                }
                mode = LOOPBACK_MODE_INCLUDE;
            }
            else if (args[0] == "include" || args[0] == "exclude")
            {
                targetPid = (uint)value;
                mode = args[0] == "include" ? LOOPBACK_MODE_INCLUDE : LOOPBACK_MODE_EXCLUDE;
            }
            else
            {
                Console.Error.WriteLine("NEXUS_AUDIO_ERROR Bilinmeyen mod.");
                return 2;
            }

            IAudioClient client = Activate(targetPid, mode);
            IntPtr format = CreateFormat();
            IntPtr eventHandle = IntPtr.Zero;
            try
            {
                Check(client.Initialize(
                    0,
                    STREAMFLAGS_LOOPBACK | STREAMFLAGS_EVENTCALLBACK | STREAMFLAGS_AUTOCONVERTPCM | STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    200000,
                    0,
                    format,
                    IntPtr.Zero), "Initialize");

                AutoResetEvent ready = new AutoResetEvent(false);
                eventHandle = ready.SafeWaitHandle.DangerousGetHandle();
                Check(client.SetEventHandle(eventHandle), "SetEventHandle");

                object service;
                Check(client.GetService(typeof(IAudioCaptureClient).GUID, out service), "GetService");
                IAudioCaptureClient capture = (IAudioCaptureClient)service;

                Stream output = Console.OpenStandardOutput();
                WatchParent();
                Check(client.Start(), "Start");
                Console.Error.WriteLine("NEXUS_AUDIO_READY");

                byte[] buffer = new byte[SAMPLE_RATE * BYTES_PER_FRAME];
                while (true)
                {
                    ready.WaitOne(100);
                    uint packet;
                    Check(capture.GetNextPacketSize(out packet), "GetNextPacketSize");
                    while (packet > 0)
                    {
                        IntPtr data;
                        uint frames;
                        uint flags;
                        ulong devicePosition;
                        ulong qpcPosition;
                        Check(capture.GetBuffer(out data, out frames, out flags, out devicePosition, out qpcPosition), "GetBuffer");
                        int bytes = (int)frames * BYTES_PER_FRAME;
                        if (bytes > buffer.Length) buffer = new byte[bytes];
                        if ((flags & BUFFERFLAGS_SILENT) != 0) Array.Clear(buffer, 0, bytes);
                        else Marshal.Copy(data, buffer, 0, bytes);
                        Check(capture.ReleaseBuffer(frames), "ReleaseBuffer");
                        output.Write(buffer, 0, bytes);
                        Check(capture.GetNextPacketSize(out packet), "GetNextPacketSize");
                    }
                    output.Flush();
                }
            }
            finally
            {
                Marshal.FreeHGlobal(format);
            }
        }

        private static IAudioClient Activate(uint targetPid, int mode)
        {
            // AUDIOCLIENT_ACTIVATION_PARAMS { ActivationType; { TargetProcessId; ProcessLoopbackMode } }
            IntPtr parameters = Marshal.AllocHGlobal(12);
            // PROPVARIANT (VT_BLOB): vt @0, cbSize @8, pBlobData @16 (x64) / @12 (x86).
            IntPtr variant = Marshal.AllocHGlobal(24);
            try
            {
                Marshal.WriteInt32(parameters, 0, ACTIVATION_TYPE_PROCESS_LOOPBACK);
                Marshal.WriteInt32(parameters, 4, (int)targetPid);
                Marshal.WriteInt32(parameters, 8, mode);
                for (int offset = 0; offset < 24; offset += 4) Marshal.WriteInt32(variant, offset, 0);
                Marshal.WriteInt16(variant, 0, (short)VT_BLOB);
                Marshal.WriteInt32(variant, 8, 12);
                Marshal.WriteIntPtr(variant, IntPtr.Size == 8 ? 16 : 12, parameters);

                ActivationHandler handler = new ActivationHandler();
                IActivateAudioInterfaceAsyncOperation operation;
                ActivateAudioInterfaceAsync(ProcessLoopbackPath, typeof(IAudioClient).GUID, variant, handler, out operation);
                if (!handler.Done.WaitOne(10000)) throw new TimeoutException("Ses arabirimi zamanında açılmadı.");
                if (handler.Result != 0 || handler.Client == null)
                {
                    throw new InvalidOperationException("Ses arabirimi açılamadı (0x" + handler.Result.ToString("X8") + ").");
                }
                GC.KeepAlive(operation);
                return (IAudioClient)handler.Client;
            }
            finally
            {
                Marshal.FreeHGlobal(variant);
                Marshal.FreeHGlobal(parameters);
            }
        }

        private static IntPtr CreateFormat()
        {
            // WAVEFORMATEX: 48 kHz, 2 kanal, 16 bit PCM.
            IntPtr format = Marshal.AllocHGlobal(18);
            Marshal.WriteInt16(format, 0, 1);
            Marshal.WriteInt16(format, 2, CHANNELS);
            Marshal.WriteInt32(format, 4, SAMPLE_RATE);
            Marshal.WriteInt32(format, 8, SAMPLE_RATE * BYTES_PER_FRAME);
            Marshal.WriteInt16(format, 12, BYTES_PER_FRAME);
            Marshal.WriteInt16(format, 14, 16);
            Marshal.WriteInt16(format, 16, 0);
            return format;
        }

        private static void WatchParent()
        {
            Thread watcher = new Thread(delegate ()
            {
                try
                {
                    Stream input = Console.OpenStandardInput();
                    byte[] scratch = new byte[64];
                    while (input.Read(scratch, 0, scratch.Length) > 0)
                    {
                    }
                }
                catch (Exception)
                {
                }
                Environment.Exit(0);
            });
            watcher.IsBackground = true;
            watcher.Start();
        }

        private static void Check(int hr, string step)
        {
            if (hr < 0) throw new InvalidOperationException(step + " başarısız (0x" + hr.ToString("X8") + ").");
        }
    }
}

import { useCallback, useEffect, useRef, useState } from "react";

import "./App.css";
// Eklemeli tema katmanı. App.css'ten SONRA gelmeli; kaldırmak için bu satırı sil.
import "./themes.css";
import { coreApi, getToken, setToken } from "./api/client";
import { ChannelSidebar } from "./components/ChannelSidebar";
import { ChatArea } from "./components/ChatArea";
import { Icon } from "./components/Icon";
import { IncomingCallModal, OutgoingCallToast, CallNoticeToast } from "./components/IncomingCallModal";
import { JoinServerPanel } from "./components/JoinServerPanel";
import { LoginForm } from "./components/LoginForm";
import { MembersPanel } from "./components/MembersPanel";
import { ProfilePanel } from "./components/ProfilePanel";
import { RegisterForm } from "./components/RegisterForm";
import { ServerRail } from "./components/ServerRail";
import { ServerInvitesPanel } from "./components/ServerInvitesPanel";
import { ServerSettingsPanel } from "./components/ServerSettingsPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { ThemeStage } from "./components/ThemeStage";
import { installThemeEffects, stampHanko } from "./themeEffects";
import { ScreenSharePicker } from "./components/ScreenSharePicker";
import { VideoStage } from "./components/VideoStage";
import { desktopBridge, labUrl } from "./desktopBridge";
// Yalnız görünürlük bayrakları; LabApp'i import etmek Lab'in ayrı chunk olmasını bozardı.
import { LAB_HAS_VISIBLE_MODULES } from "./lab/released";
import { useGateway } from "./hooks/useGateway";
import { useVoiceChannel } from "./hooks/useVoiceChannel";
import { playMessageNotification } from "./notifications";
import type { ThemeMode, VoiceSettings } from "./settings";
import { loadVoiceSettings, saveVoiceSettings } from "./settings";
import type { Channel, ChannelType, Member, Message, Server, ServerInviteList, User } from "./types";
import { composeAttachmentMessage } from "./messageContent";

const MESSAGE_LIMIT = 50;
const MESSAGE_SYNC_CONNECTED_MS = 30_000;
const MESSAGE_SYNC_DISCONNECTED_MS = 10_000;
const MESSAGE_SYNC_BACKGROUND_MS = 300_000;
const UNREAD_STORAGE_PREFIX = "nexus.unreadChannels.";

function loadUnreadCounts(userId: number): Map<number, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(`${UNREAD_STORAGE_PREFIX}${userId}`) ?? "{}");
    return new Map(
      Object.entries(raw)
        .map(([channelId, count]) => [Number(channelId), Number(count)] as const)
        .filter(([channelId, count]) =>
          Number.isInteger(channelId) && channelId > 0 && Number.isInteger(count) && count > 0
        ),
    );
  } catch {
    return new Map();
  }
}

function saveUnreadCounts(userId: number, counts: Map<number, number>): void {
  try {
    localStorage.setItem(
      `${UNREAD_STORAGE_PREFIX}${userId}`,
      JSON.stringify(Object.fromEntries(counts)),
    );
  } catch {
    // Depolama kullanılamıyorsa canlı sayaç çalışmaya devam eder.
  }
}

/**
 * Nexus Lab'i ayrı bir pencerede açar.
 *
 * Ayrı pencere bilinçlidir: Lab modülleri ana uygulamanın içine gömülü değildir ve
 * açılmaları sesli görüşmeyi, sahneyi veya sohbeti etkilemez. Masaüstü istemcisinde
 * `window.open` renderer'da engellidir; orada adres harici tarayıcıya devredilir.
 */
function openLab(serverId: number): void {
  const url = labUrl(`server=${serverId}`);
  const opened = window.open(url, "nexus-lab", "width=1200,height=880,noopener");
  opened?.focus();
}

function createMessageClientId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function inviteCodeFromLocation(): string {
  try {
    return new URLSearchParams(window.location.search).get("invite")?.trim().toUpperCase() ?? "";
  } catch {
    return "";
  }
}

function mergeIncomingMessage(current: Message[], incoming: Message): Message[] {
  if (current.some((message) => message.event_id === incoming.event_id)) {
    return current.map((message) =>
      message.event_id === incoming.event_id
        ? {
            ...message,
            ...incoming,
            reply_to: incoming.reply_to ?? message.reply_to,
            reactions:
              incoming.edited && (incoming.reactions?.length ?? 0) === 0
                ? message.reactions
                : incoming.reactions,
            delivery_status: undefined,
          }
        : message,
    );
  }
  const withoutDuplicate = current.filter(
    (message) =>
      message.event_id !== incoming.event_id &&
      (!incoming.client_id || message.client_id !== incoming.client_id),
  );
  return [{ ...incoming }, ...withoutDuplicate];
}

function mergeMessageSnapshot(snapshot: Message[], current: Message[]): Message[] {
  const likelySameMessage = (serverMessage: Message, localMessage: Message) =>
    serverMessage.sender === localMessage.sender &&
    serverMessage.content === localMessage.content &&
    serverMessage.origin_server_ts !== null &&
    localMessage.origin_server_ts !== null &&
    Math.abs(serverMessage.origin_server_ts - localMessage.origin_server_ts) < 120_000;

  const localOnly = current.filter((message) => {
    if (!message.delivery_status) return false;
    if (message.delivery_status === "sending") return true;
    return !snapshot.some((serverMessage) => likelySameMessage(serverMessage, message));
  });
  const localIds = new Set(localOnly.map((message) => message.event_id));
  const refreshed = [
    ...localOnly,
    ...snapshot.filter(
      (message) =>
        !localIds.has(message.event_id) &&
        !localOnly.some((localMessage) => likelySameMessage(message, localMessage)),
    ),
  ];
  const refreshedIds = new Set(refreshed.map((message) => message.event_id));
  // Cursor ile yüklenmiş eski sayfalar, en yeni 50 mesajın periyodik yenilenmesinde bellekte kalır.
  return [...refreshed, ...current.filter((message) => !refreshedIds.has(message.event_id))];
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");

  const [servers, setServers] = useState<Server[]>([]);
  const [activeServerId, setActiveServerId] = useState<number | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);
  const [activeVoiceChannelId, setActiveVoiceChannelId] = useState<number | null>(null);
  const [activeVoiceServerId, setActiveVoiceServerId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messageCursor, setMessageCursor] = useState<string | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [olderMessagesLoading, setOlderMessagesLoading] = useState(false);
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(() => loadVoiceSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [serverSettingsOpen, setServerSettingsOpen] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  const [voiceStageVisible, setVoiceStageVisible] = useState(true);
  // "system" çözüldükten sonraki gerçek tema; tema arka plan katmanı bunu izler.
  const [appliedTheme, setAppliedTheme] = useState<ThemeMode>("dark");
  // Tema etkileri bir kez kurulur ve güncel değerleri ref üzerinden okur;
  // böylece her tema/ayar değişiminde dinleyici sökülüp takılmaz.
  const appliedThemeRef = useRef(appliedTheme);
  appliedThemeRef.current = appliedTheme;
  const voiceSettingsRef = useRef(voiceSettings);
  voiceSettingsRef.current = voiceSettings;
  const [membersVisible, setMembersVisible] = useState(false);
  const [serverInvitesOpen, setServerInvitesOpen] = useState(false);
  const [joinServerOpen, setJoinServerOpen] = useState(() => Boolean(inviteCodeFromLocation()));
  const [joinServerInitialCode, setJoinServerInitialCode] = useState(inviteCodeFromLocation);
  const [serverInvitesLoading, setServerInvitesLoading] = useState(false);
  const [serverInvites, setServerInvites] = useState<ServerInviteList>({
    incoming: [],
    outgoing: [],
  });
  const [pendingFriendRequestCount, setPendingFriendRequestCount] = useState(0);
  const [serverMembers, setServerMembers] = useState<Member[]>([]);
  const [unreadCounts, setUnreadCounts] = useState<Map<number, number>>(new Map());

  // Sesli kanal ve gateway (presence + çağrı) hook'ları uygulama seviyesinde tutulur ki video
  // ana alanda, kontroller yan panelde gösterilebilsin ve çağrılar her yerde alınabilsin.
  const voice = useVoiceChannel(activeVoiceChannelId, voiceSettings);
  const gateway = useGateway(!!user);

  useEffect(() => {
    if (!desktopBridge.available) return;
    void desktopBridge.updatePreferences({
      closeBehavior: voiceSettings.desktopCloseBehavior,
      openAtLogin: voiceSettings.desktopOpenAtLogin,
      startMinimized: voiceSettings.desktopStartMinimized,
      autoCheckUpdates: voiceSettings.desktopAutoCheckUpdates,
      overlayEnabled: voiceSettings.desktopOverlayEnabled,
      keybinds: {
        pushToTalk: voiceSettings.desktopPushToTalkKey,
        toggleMute: voiceSettings.desktopToggleMuteKey,
        toggleDeafen: voiceSettings.desktopToggleDeafenKey,
        focusApp: voiceSettings.desktopFocusAppKey,
      },
    });
  }, [
    voiceSettings.desktopAutoCheckUpdates,
    voiceSettings.desktopCloseBehavior,
    voiceSettings.desktopFocusAppKey,
    voiceSettings.desktopOpenAtLogin,
    voiceSettings.desktopOverlayEnabled,
    voiceSettings.desktopPushToTalkKey,
    voiceSettings.desktopStartMinimized,
    voiceSettings.desktopToggleDeafenKey,
    voiceSettings.desktopToggleMuteKey,
  ]);

  useEffect(
    () =>
      desktopBridge.onAction((action) => {
        if (action.type === "toggle-mute" && voice.connected) voice.toggleMute();
        if (action.type === "toggle-deafen" && voice.connected) voice.toggleDeafen();
        if (action.type === "open-settings") setSettingsOpen(true);
      }),
    [voice.connected, voice.toggleDeafen, voice.toggleMute],
  );

  useEffect(() => {
    const channelName = channels.find((channel) => channel.id === activeVoiceChannelId)?.name ?? null;
    desktopBridge.updateVoiceState({
      connected: voice.connected,
      channelName,
      muted: voice.muted,
      deafened: voice.deafened,
      participants: [
        ...(user
          ? [{ userId: user.id, username: user.display_name || user.username, speaking: false, muted: voice.muted }]
          : []),
        ...voice.participants.map((participant) => ({
          userId: participant.user_id,
          username: participant.username,
          speaking: participant.speaking,
          muted: participant.muted,
        })),
      ],
    });
  }, [
    activeVoiceChannelId,
    channels,
    user,
    voice.connected,
    voice.deafened,
    voice.muted,
    voice.participants,
  ]);

  useEffect(() => {
    if (!desktopBridge.available) return;
    if (voiceSettings.desktopOverlayEnabled && voice.connected) void desktopBridge.openOverlay();
    if (!voiceSettings.desktopOverlayEnabled) void desktopBridge.closeOverlay();
  }, [voice.connected, voiceSettings.desktopOverlayEnabled]);

  useEffect(() => {
    const serverName = servers.find((server) => server.id === activeServerId)?.name;
    const channelName = channels.find((channel) => channel.id === activeChannelId)?.name;
    document.title = channelName ? `${channelName} · ${serverName ?? "Nexus"}` : serverName || "Nexus";
  }, [activeChannelId, activeServerId, channels, servers]);

  // Farklı bir sunucudaki kanala (çağrı kabulüyle) katılırken, kanallar yüklendikten sonra
  // hedef ses kanalına geçmek için beklemede tutulan istek.
  const pendingVoiceJoinRef = useRef<{ serverId: number; channelId: number } | null>(null);
  const pendingTextChannelRef = useRef<{ serverId: number; channelId: number } | null>(null);
  const callNotificationRef = useRef<Notification | null>(null);
  const friendNotificationRef = useRef<Notification | null>(null);
  const activeChannelIdRef = useRef(activeChannelId);
  activeChannelIdRef.current = activeChannelId;

  useEffect(() => {
    setUnreadCounts(user ? loadUnreadCounts(user.id) : new Map());
  }, [user?.id]);

  useEffect(() => {
    if (!user || !activeChannelId) return;
    setUnreadCounts((previous) => {
      if (!previous.has(activeChannelId)) return previous;
      const next = new Map(previous);
      next.delete(activeChannelId);
      saveUnreadCounts(user.id, next);
      return next;
    });
  }, [activeChannelId, user]);

  const loadServerInvites = useCallback(async () => {
    if (!user) return;
    setServerInvitesLoading(true);
    try {
      setServerInvites(await coreApi.listServerInvites());
    } catch {
      // Gateway olayı veya panel yeniden açıldığında tekrar denenir.
    } finally {
      setServerInvitesLoading(false);
    }
  }, [user]);

  const loadFriendRequestCount = useCallback(async () => {
    if (!user) {
      setPendingFriendRequestCount(0);
      return;
    }
    try {
      const requests = await coreApi.listFriendRequests();
      setPendingFriendRequestCount(requests.incoming.length);
    } catch {
      // Anlık ağ hatasında mevcut sayaç korunur; gateway veya zamanlayıcı tekrar uzlaştırır.
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    void loadServerInvites();
    const timer = window.setInterval(() => void loadServerInvites(), 30_000);
    return () => window.clearInterval(timer);
  }, [gateway.socialEventSequence, loadServerInvites, user]);

  useEffect(() => {
    if (!user) {
      setPendingFriendRequestCount(0);
      return;
    }
    void loadFriendRequestCount();
    const timer = window.setInterval(() => void loadFriendRequestCount(), 15_000);
    return () => window.clearInterval(timer);
  }, [gateway.socialEventSequence, loadFriendRequestCount, user]);

  useEffect(() => {
    const event = gateway.socialEvent;
    if (!event || event.event !== "friend-request") return;
    if (!voiceSettings.desktopNotifications || gateway.selfStatus.status === "dnd") return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (!document.hidden) return;
    friendNotificationRef.current?.close();
    try {
      const notification = new Notification("Yeni arkadaşlık isteği", {
        body: "İsteği görmek ve yanıtlamak için Nexus'u açın.",
        tag: "nexus-friend-request",
      });
      notification.onclick = () => {
        window.focus();
        setProfileOpen(true);
        notification.close();
      };
      friendNotificationRef.current = notification;
    } catch {
      // Bildirim desteği yoksa görünür sayaç ve sosyal panel çalışmaya devam eder.
    }
  }, [
    gateway.selfStatus.status,
    gateway.socialEvent?.sequence,
    voiceSettings.desktopNotifications,
  ]);

  // Gelen çağrıda masaüstü bildirimi (sekme arka plandayken bile duyulur). Ayar + izin gerektirir.
  useEffect(() => {
    const call = gateway.incomingCall;
    callNotificationRef.current?.close();
    callNotificationRef.current = null;
    if (!call || !voiceSettings.desktopNotifications || gateway.selfStatus.status === "dnd") return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (!document.hidden) return; // sekme öndeyse modal zaten görünür
    try {
      const n = new Notification(`${call.fromUsername} seni arıyor`, {
        body: `🔊 ${call.channelName} kanalına davet`,
        tag: "nexus-call",
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
      callNotificationRef.current = n;
    } catch {
      /* bildirim oluşturulamadı - yok say */
    }
    return () => {
      callNotificationRef.current?.close();
      callNotificationRef.current = null;
    };
  }, [gateway.incomingCall, gateway.selfStatus.status, voiceSettings.desktopNotifications]);

  // Rahatsız etmeyin durumunda çağrı ekranı ve zil hiç açılmaz; arayana doğrudan meşgul yanıtı gider.
  useEffect(() => {
    if (gateway.selfStatus.status === "dnd" && gateway.incomingCall) gateway.rejectCall();
  }, [gateway.incomingCall, gateway.rejectCall, gateway.selfStatus.status]);

  // Tema uygula.
  //
  // "system" işletim sistemi tercihini izler ve anlık değişimi dinler.
  // "dark" data-theme'i hiç yazmaz (koyu, App.css'teki varsayılan köktür).
  // Diğer tüm temalar kendi adlarını data-theme olarak yazar; kuralları
  // themes.css içinde, kendi seçicileri altında yaşar.
  useEffect(() => {
    const root = document.documentElement;
    const apply = (theme: ThemeMode) => {
      if (theme === "dark") root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", theme);
      // Canvas katmanı "system" gibi dolaylı değerleri değil, çözülmüş temayı bilmeli.
      setAppliedTheme(theme);
    };
    if (voiceSettings.theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      const sync = (light: boolean) => apply(light ? "light" : "dark");
      sync(mq.matches);
      const handler = (e: MediaQueryListEvent) => sync(e.matches);
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
    apply(voiceSettings.theme);
  }, [voiceSettings.theme]);

  // Temaya bağlı ses/mühür etkileri. Yalnız ilgili tema etkinken iş yaparlar.
  useEffect(() => {
    return installThemeEffects(
      () => appliedThemeRef.current,
      () => voiceSettingsRef.current.themeSoundEffects,
    );
  }, []);

  // İlk açılışta saklı bir token varsa oturumu doğrula.
  useEffect(() => {
    if (!getToken()) {
      setAuthChecked(true);
      return;
    }
    coreApi
      .me()
      .then(setUser)
      .catch(() => setToken(null))
      .finally(() => setAuthChecked(true));
  }, []);

  // Kullanıcı girişi tamamlanınca üyesi olduğu sunucuları çek.
  useEffect(() => {
    if (!user) return;
    coreApi.myServers().then((list) => {
      setServers(list);
      setActiveServerId((current) => current ?? list[0]?.id ?? null);
    });
  }, [user]);

  // Metin kanalları arasında gezinmek mevcut ses bağlantısını etkilemez.
  useEffect(() => {
    if (!activeServerId) {
      setChannels([]);
      setServerMembers([]);
      setActiveChannelId(null);
      return;
    }
    coreApi.listChannels(activeServerId).then((list) => {
      setChannels(list);
      setActiveChannelId((current) =>
        list.some((c) => c.id === current && c.type === "text")
          ? current
          : (list.find((c) => c.type === "text")?.id ?? null),
      );
      // Çağrı kabulü sonrası beklemede bir katılım varsa ve bu sunucuya aitse, hedef kanala gir.
      const pending = pendingVoiceJoinRef.current;
      if (pending && pending.serverId === activeServerId) {
        pendingVoiceJoinRef.current = null;
        if (list.some((c) => c.id === pending.channelId)) {
          setActiveVoiceChannelId(pending.channelId);
          setActiveVoiceServerId(pending.serverId);
        }
      }
      const pendingText = pendingTextChannelRef.current;
      if (pendingText && pendingText.serverId === activeServerId) {
        pendingTextChannelRef.current = null;
        if (list.some((c) => c.id === pendingText.channelId && c.type === "text")) {
          setActiveChannelId(pendingText.channelId);
        }
      }
    });
    coreApi.listMembers(activeServerId).then(setServerMembers).catch(() => setServerMembers([]));
  }, [activeServerId]);

  // Gateway normal mesajları doğrudan taşır. Bu döngü yalnızca bağlantı kesintileri ve ayrı
  // worker'dan gelen AI cevapları için düşük frekanslı güvenlik ağıdır.
  useEffect(() => {
    if (!activeChannelId) {
      setMessages([]);
      setMessageCursor(null);
      setHasMoreMessages(false);
      return;
    }
    let cancelled = false;
    let timeoutId: number | null = null;
    let loading = false;
    let initialized = false;
    const channelId = activeChannelId;
    setMessages([]);
    setMessageCursor(null);
    setHasMoreMessages(false);

    function nextDelay() {
      if (document.hidden) return MESSAGE_SYNC_BACKGROUND_MS;
      return gateway.connected ? MESSAGE_SYNC_CONNECTED_MS : MESSAGE_SYNC_DISCONNECTED_MS;
    }

    function scheduleNext() {
      if (cancelled) return;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(() => void load(), nextDelay());
    }

    async function load() {
      if (loading || cancelled) return;
      loading = true;
      try {
        const page = await coreApi.listMessages(channelId, MESSAGE_LIMIT);
        if (!cancelled && activeChannelIdRef.current === channelId) {
          setMessages((current) => mergeMessageSnapshot(page.items, current));
          if (!initialized) {
            initialized = true;
            setMessageCursor(page.next_cursor);
            setHasMoreMessages(page.has_more);
          }
        }
      } catch {
        // Gateway çalışmaya devam edebilir; bir sonraki düşük frekanslı senkronizasyonda tekrar denenir.
      } finally {
        loading = false;
        scheduleNext();
      }
    }

    function handleVisibilityChange() {
      if (!document.hidden) {
        if (timeoutId !== null) window.clearTimeout(timeoutId);
        void load();
      } else {
        scheduleNext();
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    void load();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [activeChannelId, gateway.connected]);

  // Gerçek zamanlı: mesaj payload'ını veya silme olayını doğrudan yerel listeye uygula.
  // Eski backend payload göndermiyorsa geriye uyumluluk için tek seferlik snapshot çekilir.
  useEffect(() => {
    const event = gateway.channelMessage;
    if (!activeChannelId || !event || event.channelId !== activeChannelId) return;
    if (event.deletedEventId) {
      setMessages((current) => current.filter((message) => message.event_id !== event.deletedEventId));
      return;
    }
    if (event.message) {
      setMessages((current) => mergeIncomingMessage(current, event.message!));
      return;
    }
    let cancelled = false;
    coreApi.listMessages(activeChannelId).then((page) => {
      if (!cancelled) setMessages((current) => mergeMessageSnapshot(page.items, current));
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateway.channelMessage?.sequence]);

  useEffect(() => {
    const event = gateway.channelMeta;
    if (
      !event ||
      !event.eventId ||
      !event.reactions ||
      event.channelId !== activeChannelIdRef.current
    ) return;
    setMessages((current) =>
      current.map((message) =>
        message.event_id === event.eventId
          ? { ...message, reactions: event.reactions ?? [] }
          : message,
      ),
    );
  }, [gateway.channelMeta?.sequence]);

  useEffect(() => {
    const event = gateway.channelMessage;
    const message = event?.message;
    if (!event || !message || !user || message.sender === user.matrix_user_id) return;
    if (event.channelId === activeChannelIdRef.current) return;
    setUnreadCounts((previous) => {
      const next = new Map(previous);
      next.set(event.channelId, Math.min(999, (next.get(event.channelId) ?? 0) + 1));
      saveUnreadCounts(user.id, next);
      return next;
    });
  }, [gateway.channelMessage?.sequence, user]);

  useEffect(() => {
    const event = gateway.directMessage;
    if (!event || !user || event.senderId === user.id) return;
    if (gateway.selfStatus.status === "dnd") return;
    const sender = event.message.sender.replace(/^@/, "").split(":")[0];
    if (!document.hidden) return;
    if (voiceSettings.notificationSound) playMessageNotification();
    if (
      document.hidden &&
      voiceSettings.desktopNotifications &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      try {
        const notification = new Notification(`${sender} sana özel mesaj gönderdi`, {
          body: event.message.content.slice(0, 180),
          tag: `nexus-direct-${event.conversationId}`,
        });
        notification.onclick = () => {
          window.focus();
          setProfileOpen(true);
          notification.close();
        };
      } catch {
        /* uygulama içi bildirim devam eder */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateway.directMessage?.sequence]);

  // Aktif olmayan kanallardaki mesajlar için kenar bildirimi, kısa ses ve izin verilmişse
  // tarayıcı dışı sistem bildirimi üret. DND bütün yolları tek noktadan kapatır.
  useEffect(() => {
    const event = gateway.channelMessage;
    const message = event?.message;
    if (!event || !message || !user || message.sender === user.matrix_user_id) return;
    if (gateway.selfStatus.status === "dnd") return;
    if (!document.hidden) return;

    const sender = message.sender.replace(/^@/, "").split(":")[0];
    const mentioned = message.mentioned_user_ids?.includes(user.id) ?? false;
    if (mentioned && !voiceSettings.mentionNotifications) return;
    if (voiceSettings.notificationSound) playMessageNotification();
    if (
      voiceSettings.desktopNotifications &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      try {
        const notification = new Notification(
          mentioned ? `${sender} senden bahsetti` : `${sender} yeni bir mesaj gönderdi`,
          {
          body: message.content.slice(0, 180),
          tag: `nexus-message-${event.channelId}`,
          },
        );
        notification.onclick = () => {
          window.focus();
          if (event.serverId === activeServerId) setActiveChannelId(event.channelId);
          else {
            pendingTextChannelRef.current = {
              serverId: event.serverId,
              channelId: event.channelId,
            };
            setActiveServerId(event.serverId);
          }
          notification.close();
        };
      } catch {
        /* sistem bildirimi kullanılamıyorsa sessizce devam et */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateway.channelMessage?.sequence]);

  async function handleLoadOlderMessages() {
    if (!activeChannelId || !messageCursor || olderMessagesLoading) return;
    const channelId = activeChannelId;
    setOlderMessagesLoading(true);
    try {
      const page = await coreApi.listMessages(channelId, MESSAGE_LIMIT, messageCursor);
      if (activeChannelIdRef.current !== channelId) return;
      setMessages((current) => {
        const known = new Set(current.map((message) => message.event_id));
        return [...current, ...page.items.filter((message) => !known.has(message.event_id))];
      });
      setMessageCursor(page.next_cursor);
      setHasMoreMessages(page.has_more);
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Eski mesajlar yüklenemedi");
    } finally {
      setOlderMessagesLoading(false);
    }
  }

  async function handleLogin(username: string, password: string) {
    setAuthError(null);
    try {
      const { access_token } = await coreApi.login(username, password);
      setToken(access_token);
      setUser(await coreApi.me());
      const inviteCode = inviteCodeFromLocation();
      if (inviteCode) {
        setJoinServerInitialCode(inviteCode);
        setJoinServerOpen(true);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Giriş başarısız");
    }
  }

  async function handleRegister(username: string, email: string, password: string) {
    setAuthError(null);
    try {
      await coreApi.register(username, email, password);
      const { access_token } = await coreApi.login(username, password);
      setToken(access_token);
      setUser(await coreApi.me());
      const inviteCode = inviteCodeFromLocation();
      if (inviteCode) {
        setJoinServerInitialCode(inviteCode);
        setJoinServerOpen(true);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Kayıt başarısız");
    }
  }

  function handleLogout() {
    setProfileOpen(false);
    setSettingsOpen(false);
    setServerSettingsOpen(false);
    setServerInvitesOpen(false);
    setJoinServerOpen(false);
    setToken(null);
    setUser(null);
    setServers([]);
    setActiveServerId(null);
    setChannels([]);
    setActiveChannelId(null);
    setActiveVoiceChannelId(null);
    setActiveVoiceServerId(null);
    setMessages([]);
    setServerInvites({ incoming: [], outgoing: [] });
  }

  async function handleAcceptServerInvite(inviteId: number): Promise<Server> {
    const joinedServer = await coreApi.acceptServerInvite(inviteId);
    setServers((current) => [
      ...current.filter((server) => server.id !== joinedServer.id),
      joinedServer,
    ]);
    setActiveServerId(joinedServer.id);
    setServerInvitesOpen(false);
    await loadServerInvites();
    return joinedServer;
  }

  async function handleDeclineServerInvite(inviteId: number): Promise<void> {
    await coreApi.declineServerInvite(inviteId);
    await loadServerInvites();
  }

  async function handleCreateServer(name: string) {
    const server = await coreApi.createServer(name);
    setServers((prev) => [...prev, server]);
    setActiveServerId(server.id);
  }

  async function handleUpdateServer(
    serverId: number,
    patch: { name: string; description: string | null },
  ) {
    try {
      const updated = await coreApi.updateServer(serverId, patch);
      setServers((prev) => prev.map((s) => (s.id === serverId ? updated : s)));
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Sunucu yeniden adlandırılamadı");
    }
  }

  function dropServer(serverId: number) {
    if (activeVoiceServerId === serverId) {
      setActiveVoiceChannelId(null);
      setActiveVoiceServerId(null);
    }
    setServers((prev) => {
      const remaining = prev.filter((s) => s.id !== serverId);
      setActiveServerId((current) => (current === serverId ? (remaining[0]?.id ?? null) : current));
      return remaining;
    });
  }

  async function handleDeleteServer(serverId: number) {
    const server = servers.find((s) => s.id === serverId);
    if (!window.confirm(`"${server?.name ?? "sunucu"}" sunucusu kalıcı olarak silinsin mi? Bu geri alınamaz.`))
      return;
    try {
      await coreApi.deleteServer(serverId);
      dropServer(serverId);
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Sunucu silinemedi");
    }
  }

  async function handleLeaveServer(serverId: number) {
    const server = servers.find((s) => s.id === serverId);
    if (!window.confirm(`"${server?.name ?? "sunucu"}" sunucusundan ayrılmak istiyor musun?`)) return;
    try {
      await coreApi.removeMember(serverId, user!.id);
      dropServer(serverId);
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Sunucudan ayrılınamadı");
    }
  }

  async function handleCreateChannel(name: string, type: ChannelType) {
    if (!activeServerId) return;
    const channel = await coreApi.createChannel(activeServerId, name, type);
    setChannels((prev) => [...prev, channel]);
    if (type === "voice") {
      setActiveVoiceChannelId(channel.id);
      setActiveVoiceServerId(activeServerId);
    } else {
      setActiveChannelId(channel.id);
    }
  }

  function handleToggleVoice(channelId: number) {
    setVoiceStageVisible(true);
    if (activeVoiceChannelId === channelId) {
      setActiveVoiceChannelId(null);
      setActiveVoiceServerId(null);
    } else {
      setActiveVoiceChannelId(channelId);
      setActiveVoiceServerId(activeServerId);
    }
  }

  async function handleRenameChannel(channelId: number) {
    if (!activeServerId) return;
    const channel = channels.find((c) => c.id === channelId);
    const name = window.prompt("Yeni kanal adı:", channel?.name ?? "");
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const updated = await coreApi.updateChannel(activeServerId, channelId, { name: trimmed });
      setChannels((prev) => prev.map((c) => (c.id === channelId ? updated : c)));
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Kanal yeniden adlandırılamadı");
    }
  }

  async function handleDeleteChannel(channelId: number) {
    if (!activeServerId) return;
    const channel = channels.find((c) => c.id === channelId);
    if (!window.confirm(`"${channel?.name ?? "kanal"}" kanalı silinsin mi? Bu geri alınamaz.`)) return;
    try {
      await coreApi.deleteChannel(activeServerId, channelId);
      setChannels((prev) => prev.filter((c) => c.id !== channelId));
      setActiveChannelId((current) => (current === channelId ? null : current));
      setActiveVoiceChannelId((current) => (current === channelId ? null : current));
      if (activeVoiceChannelId === channelId && activeVoiceServerId === activeServerId) {
        setActiveVoiceServerId(null);
      }
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Kanal silinemedi");
    }
  }

  function joinVoiceChannel(serverId: number, channelId: number) {
    if (serverId === activeServerId) {
      setActiveVoiceChannelId(channelId);
      setActiveVoiceServerId(serverId);
    } else {
      pendingVoiceJoinRef.current = { serverId, channelId };
      setActiveServerId(serverId);
    }
  }

  // Bir üyeyi ses kanalına çağır: arayan da kanala girer, hedefe zil gider.
  function handleCallMember(userId: number, username: string) {
    setCallError(null);
    const targetChannel = activeVoiceChannelId
      ? channels.find((c) => c.id === activeVoiceChannelId)
      : channels.find((c) => c.type === "voice");
    if (!targetChannel) {
      setCallError("Bu sunucuda ses kanalı yok. Önce bir ses kanalı oluşturun.");
      return;
    }
    setActiveVoiceChannelId(targetChannel.id);
    setActiveVoiceServerId(targetChannel.server_id);
    setVoiceStageVisible(true);
    gateway.inviteToCall(targetChannel.id, userId, username);
  }

  function handleAcceptCall() {
    const call = gateway.acceptCall();
    if (call) joinVoiceChannel(call.serverId, call.channelId);
  }

  async function handleSendMessage(content: string, file?: File, replyTo?: Message) {
    if (!activeChannelId) return false;
    const channelId = activeChannelId;
    let outgoingContent = content;
    if (file) {
      try {
        const attachment = await coreApi.uploadAttachment(file);
        outgoingContent = composeAttachmentMessage(attachment, content);
      } catch (err) {
        setCallError(err instanceof Error ? err.message : "Dosya yüklenemedi");
        return false;
      }
    }
    const clientId = createMessageClientId();
    const optimistic: Message = {
      event_id: `pending-${clientId}`,
      sender: user?.matrix_user_id ?? `@${user?.username ?? "sen"}:nexus`,
      content: outgoingContent,
      origin_server_ts: Date.now(),
      client_id: clientId,
      delivery_status: "sending",
      reply_to: replyTo ? {
        event_id: replyTo.event_id,
        sender: replyTo.sender,
        content: replyTo.content,
      } : null,
    };
    setMessages((current) => mergeIncomingMessage(current, optimistic));
    try {
      const sent = await coreApi.sendMessage(
        channelId,
        outgoingContent,
        clientId,
        replyTo?.event_id,
      );
      if (activeChannelIdRef.current === channelId) {
        setMessages((current) =>
          sent.hidden
            ? current.filter((message) => message.client_id !== clientId)
            : mergeIncomingMessage(current, sent),
        );
      }
      // Sessiz Mürekkep: sunucu teslimi onayladığında hanko mührü basılır.
      // İyimser gönderimde değil, gerçekten ulaştığında.
      stampHanko();
    } catch (err) {
      if (activeChannelIdRef.current === channelId) {
        setMessages((current) =>
          current.map((message) =>
            message.client_id === clientId ? { ...message, delivery_status: "failed" } : message,
          ),
        );
      }
      setCallError(err instanceof Error ? err.message : "Mesaj gönderilemedi");
    }
    return true;
  }

  async function handleJoinServer(code: string) {
    const joinedServer = await coreApi.joinServerByCode(code);
    setServers((current) => [
      ...current.filter((server) => server.id !== joinedServer.id),
      joinedServer,
    ]);
    setActiveServerId(joinedServer.id);
    setJoinServerOpen(false);
    setJoinServerInitialCode("");
    if (!desktopBridge.available && window.location.search) {
      const url = new URL(window.location.href);
      url.searchParams.delete("invite");
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
    }
  }

  async function handleEditMessage(eventId: string, content: string) {
    if (!activeChannelId) return;
    const channelId = activeChannelId;
    const previous = messages.find((message) => message.event_id === eventId);
    setMessages((current) =>
      current.map((message) =>
        message.event_id === eventId ? { ...message, content, edited: true } : message,
      ),
    );
    try {
      await coreApi.editMessage(channelId, eventId, content);
    } catch (err) {
      if (previous) {
        setMessages((current) =>
          current.map((message) => (message.event_id === eventId ? previous : message)),
        );
      }
      setCallError(err instanceof Error ? err.message : "Mesaj düzenlenemedi");
    }
  }

  async function handleToggleReaction(eventId: string, emoji: string) {
    if (!activeChannelId) return;
    const channelId = activeChannelId;
    const previous = messages.find((message) => message.event_id === eventId)?.reactions ?? [];
    setMessages((current) =>
      current.map((message) => {
        if (message.event_id !== eventId) return message;
        const reactions = [...(message.reactions ?? [])];
        const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
        if (index < 0) reactions.push({ emoji, count: 1, me: true });
        else if (reactions[index].me && reactions[index].count <= 1) reactions.splice(index, 1);
        else {
          reactions[index] = {
            ...reactions[index],
            count: Math.max(0, reactions[index].count + (reactions[index].me ? -1 : 1)),
            me: !reactions[index].me,
          };
        }
        return { ...message, reactions: reactions.filter((reaction) => reaction.count > 0) };
      }),
    );
    try {
      const update = await coreApi.toggleReaction(channelId, eventId, emoji);
      if (activeChannelIdRef.current === channelId) {
        setMessages((current) =>
          current.map((message) =>
            message.event_id === eventId ? { ...message, reactions: update.reactions } : message,
          ),
        );
      }
    } catch (err) {
      setMessages((current) =>
        current.map((message) =>
          message.event_id === eventId ? { ...message, reactions: previous } : message,
        ),
      );
      setCallError(err instanceof Error ? err.message : "Reaksiyon güncellenemedi");
    }
  }

  function handleRetryMessage(clientId: string, content: string, replyTo?: Message["reply_to"]) {
    setMessages((current) => current.filter((message) => message.client_id !== clientId));
    void handleSendMessage(
      content,
      undefined,
      replyTo ? {
        event_id: replyTo.event_id,
        sender: replyTo.sender,
        content: replyTo.content,
        origin_server_ts: null,
      } : undefined,
    );
  }

  async function handleDeleteMessage(eventId: string) {
    if (!activeChannelId) return;
    const channelId = activeChannelId;
    // İyimser güncelleme: mesajı hemen kaldır, sonra sunucu sonucuyla senkronize et.
    setMessages((prev) => prev.filter((m) => m.event_id !== eventId));
    const removed = messages.find((message) => message.event_id === eventId);
    try {
      await coreApi.deleteMessage(channelId, eventId);
    } catch (err) {
      if (removed && activeChannelIdRef.current === channelId) {
        setMessages((current) => mergeIncomingMessage(current, removed));
      }
      setCallError(err instanceof Error ? err.message : "Mesaj silinemedi");
    }
  }

  if (!authChecked) {
    return <div className="app-loading">Yükleniyor...</div>;
  }

  if (!user) {
    return (
      <>
        <ThemeStage theme={appliedTheme} callActive={false} />
        {authMode === "login" ? (
          <LoginForm onLogin={handleLogin} onSwitchToRegister={() => { setAuthError(null); setAuthMode("register"); }} error={authError} />
        ) : (
          <RegisterForm
            onRegister={handleRegister}
            onSwitchToLogin={() => { setAuthError(null); setAuthMode("login"); }}
            error={authError}
          />
        )}
      </>
    );
  }

  const activeServer = servers.find((s) => s.id === activeServerId);
  const activeChannel = channels.find((c) => c.id === activeChannelId);

  return (
    <div className={membersVisible ? "app-shell app-shell--members-open" : "app-shell"}>
      <ThemeStage theme={appliedTheme} callActive={voice.connected} />
      <ServerRail
        servers={servers}
        activeServerId={activeServerId}
        onSelect={setActiveServerId}
        onCreateServer={handleCreateServer}
        onOpenJoin={() => {
          setJoinServerInitialCode("");
          setJoinServerOpen(true);
        }}
        inviteCount={serverInvites.incoming.length}
        onOpenInvites={() => {
          setServerInvitesOpen(true);
          void loadServerInvites();
        }}
      />
      {activeServer && membersVisible ? (
        <MembersPanel
          serverId={activeServer.id}
          serverName={activeServer.name}
          canInvite={activeServer.owner_id === user.id}
          currentUserId={user.id}
          presences={gateway.presences}
          onCallMember={handleCallMember}
          onClose={() => setMembersVisible(false)}
          onInviteSent={() => void loadServerInvites()}
        />
      ) : null}
      <ChannelSidebar
        server={activeServer}
        channels={channels}
        activeChannelId={activeChannelId}
        onSelect={setActiveChannelId}
        activeVoiceChannelId={activeVoiceServerId === activeServerId ? activeVoiceChannelId : null}
        onToggleVoice={handleToggleVoice}
        currentUser={user}
        voiceSettings={voiceSettings}
        voice={voice}
        canCreateChannel={activeServer?.owner_id === user.id}
        onCreateChannel={handleCreateChannel}
        onRenameChannel={handleRenameChannel}
        onDeleteChannel={handleDeleteChannel}
        onOpenServerSettings={() => setServerSettingsOpen(true)}
        voiceStates={gateway.voiceStates}
        pendingFriendRequestCount={pendingFriendRequestCount}
        onOpenProfile={() => setProfileOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        unreadCounts={unreadCounts}
      />
      <div className={voiceStageVisible && voice.connected ? "app-main" : "app-main app-main--chat-focus"}>
        <header className="app-main__toolbar">
          <div className="app-main__context">
            <span className="app-main__channel-mark">
              <Icon name={activeChannel?.type === "voice" ? "volume" : "hash"} />
            </span>
            <div className="app-main__context-copy">
              <strong>{activeChannel?.name ?? "Genel görünüm"}</strong>
              <span>
                {activeServer?.name ?? "Nexus"}
                {activeChannel
                  ? ` · ${activeChannel.type === "voice" ? "Ses kanalı" : "Metin kanalı"}`
                  : ""}
                {activeServer ? ` · ${serverMembers.length} üye` : ""}
              </span>
            </div>
          </div>
          <div className="app-main__toolbar-actions">
            {voice.connected ? (
              <span className="connection-pill">
                <span className="connection-pill__dot" />
                Ses bağlı
              </span>
            ) : null}
            {activeServer && LAB_HAS_VISIBLE_MODULES ? (
              <button
                type="button"
                className="toolbar-action toolbar-action--lab"
                onClick={() => openLab(activeServer.id)}
                title="Highlight, meme, roast ve oyun modüllerini ayrı bir pencerede aç"
              >
                <Icon name="sparkles" />
                <span>Lab</span>
              </button>
            ) : null}
            {activeServer ? (
              <button
                type="button"
                className={membersVisible ? "toolbar-action toolbar-action--active" : "toolbar-action"}
                onClick={() => setMembersVisible((visible) => !visible)}
                title={membersVisible ? "Üyeler panelini kapat" : "Üyeler panelini aç"}
              >
                <Icon name="users" />
                <span>{membersVisible ? "Üyeleri kapat" : "Üyeler"}</span>
              </button>
            ) : null}
            {voice.connected ? (
              <button
                type="button"
                className="toolbar-action"
                onClick={() => setVoiceStageVisible((visible) => !visible)}
                title={voiceStageVisible ? "Canlı sahneyi gizle" : "Canlı sahneyi göster"}
              >
                <Icon name="screen" />
                <span>{voiceStageVisible ? "Sahneyi gizle" : "Canlı sahneyi göster"}</span>
              </button>
            ) : null}
            <div
              id="channel-toolbar-portal"
              className="app-main__channel-tools"
              aria-label="Kanal araçları"
            />
          </div>
        </header>
        {!window.isSecureContext ? (
          <div className="security-context-banner" role="alert">
            <strong>Bağlantı güvenli değil</strong>
            <span>
              Ses, kamera ve bildirimler bu oturumda çalışmayabilir. Adresi yalnız
              {" "}<b>https://nexus.cekin.gen.tr</b> üzerinden açın ve sertifika uyarısını geçmeyin.
            </span>
          </div>
        ) : null}
        {voiceStageVisible && voice.connected ? <VideoStage
          currentUser={user}
          participants={voice.participants}
          voice={voice}
          onHide={() => setVoiceStageVisible(false)}
          onLeave={() => {
            if (activeVoiceChannelId) handleToggleVoice(activeVoiceChannelId);
          }}
        /> : null}
        <ChatArea
          channel={activeChannel}
          messages={messages}
          currentMatrixUserId={user.matrix_user_id}
          currentUserId={user.id}
          members={serverMembers}
          onSendMessage={handleSendMessage}
          onEditMessage={handleEditMessage}
          onDeleteMessage={handleDeleteMessage}
          onToggleReaction={handleToggleReaction}
          onRetryMessage={handleRetryMessage}
          hasMoreMessages={hasMoreMessages}
          loadingOlder={olderMessagesLoading}
          onLoadOlder={handleLoadOlderMessages}
          typingUsers={[...(gateway.typingUsers.get(activeChannel?.id ?? 0)?.values() ?? [])]}
          onTypingChange={(typing) => {
            if (activeChannel) gateway.sendTyping(activeChannel.id, typing);
          }}
          pinUpdateSequence={
            gateway.channelMeta?.channelId === activeChannel?.id && gateway.channelMeta?.pinsChanged
              ? (gateway.channelMeta?.sequence ?? 0)
              : 0
          }
        />
      </div>
      {profileOpen ? (
        <ProfilePanel
          currentUser={user}
          presences={gateway.presences}
          directMessage={gateway.directMessage}
          socialEventSequence={gateway.socialEventSequence}
          onClose={() => setProfileOpen(false)}
          onOpenSettings={() => setSettingsOpen(true)}
          onLogout={handleLogout}
        />
      ) : null}
      {joinServerOpen ? (
        <JoinServerPanel
          initialCode={joinServerInitialCode}
          onJoin={handleJoinServer}
          onClose={() => setJoinServerOpen(false)}
        />
      ) : null}
      {serverInvitesOpen ? (
        <ServerInvitesPanel
          invites={serverInvites}
          loading={serverInvitesLoading}
          onAccept={handleAcceptServerInvite}
          onDecline={handleDeclineServerInvite}
          onClose={() => setServerInvitesOpen(false)}
        />
      ) : null}
      {activeServer && serverSettingsOpen ? (
        <ServerSettingsPanel
          server={activeServer}
          canManage={activeServer.owner_id === user.id}
          onClose={() => setServerSettingsOpen(false)}
          onSave={(patch) => handleUpdateServer(activeServer.id, patch)}
          onDelete={() => {
            setServerSettingsOpen(false);
            void handleDeleteServer(activeServer.id);
          }}
          onLeave={() => {
            setServerSettingsOpen(false);
            void handleLeaveServer(activeServer.id);
          }}
        />
      ) : null}
      {settingsOpen ? (
        <SettingsPanel
          settings={voiceSettings}
          currentUser={user}
          onUserUpdated={setUser}
          onClose={() => setSettingsOpen(false)}
          onChange={setVoiceSettings}
          selfStatus={gateway.selfStatus}
          onStatusChange={gateway.setStatus}
        />
      ) : null}
      {voice.screenPickerOpen && voice.connected ? (
        <ScreenSharePicker
          settings={voiceSettings}
          onSettingsChange={(patch) => {
            setVoiceSettings((previous) => {
              const next = { ...previous, ...patch };
              saveVoiceSettings(next);
              return next;
            });
          }}
          onStart={voice.startScreenShare}
          onCancel={voice.closeScreenPicker}
        />
      ) : null}
      {gateway.incomingCall && gateway.selfStatus.status !== "dnd" ? (
        <IncomingCallModal
          call={gateway.incomingCall}
          sound={voiceSettings.callRingtone}
          onAccept={handleAcceptCall}
          onReject={gateway.rejectCall}
        />
      ) : null}
      {gateway.outgoingCall ? (
        <OutgoingCallToast call={gateway.outgoingCall} onCancel={gateway.cancelCall} />
      ) : null}
      {gateway.notice ? (
        <CallNoticeToast notice={gateway.notice} onDismiss={gateway.clearNotice} />
      ) : null}
      {callError ? (
        <CallNoticeToast notice={{ kind: "error", text: callError }} onDismiss={() => setCallError(null)} />
      ) : null}
    </div>
  );
}

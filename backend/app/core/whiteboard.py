"""Ses kanalına bağlı ortak çizim tahtası.

Aynı ses kanalındaki herkes tek bir tahtayı paylaşır: herkes çizebilir, silgiyle herkesin
çizimini silebilir, tahtayı temizleyebilir ve kendi son çizgisini geri alabilir.

Tasarım kararları (kaynak tüketimi düşük kalsın diye):

- Tahta yalnız bellekte tutulur; veritabanına yazılmaz. Kanaldaki son kişi ayrılınca silinir.
- Koordinatlar istemcide 0..10000 aralığına ölçeklenmiş tam sayılardır ve ``array('H')``
  (nokta başına 4 bayt) içinde saklanır. Tahta başına nokta ve çizgi sayısı sınırlıdır;
  sınır aşılınca en eski çizgiler düşürülür ve istemcilere bildirilir.
- Mesajlar zaten açık olan ses kanalı WebSocket'i üzerinden akar; ek bağlantı açılmaz.
"""

from __future__ import annotations

import re
import time
from array import array
from collections import OrderedDict
from dataclasses import dataclass, field

COORD_MAX = 10_000
MAX_POINTS_PER_MESSAGE = 256
MAX_POINTS_PER_STROKE = 4_000
MAX_POINTS_PER_BOARD = 80_000
MAX_STROKES_PER_BOARD = 2_000
MIN_SIZE = 1
MAX_SIZE = 80
TOOLS = frozenset({"pen", "eraser"})

_STROKE_ID = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


@dataclass
class Stroke:
    id: str
    user_id: int
    tool: str
    color: str
    size: int
    points: array = field(default_factory=lambda: array("H"))
    done: bool = False

    @property
    def point_count(self) -> int:
        return len(self.points) // 2

    def to_payload(self) -> dict:
        return {
            "id": self.id,
            "user_id": self.user_id,
            "tool": self.tool,
            "color": self.color,
            "size": self.size,
            "points": self.points.tolist(),
            "done": self.done,
        }


@dataclass
class Board:
    strokes: "OrderedDict[str, Stroke]" = field(default_factory=OrderedDict)
    total_points: int = 0


def parse_points(raw: object) -> array | None:
    """[x0, y0, x1, y1, ...] listesini doğrular; geçersizse None döner."""
    if not isinstance(raw, list) or len(raw) % 2 or len(raw) > MAX_POINTS_PER_MESSAGE * 2:
        return None
    values = array("H")
    for value in raw:
        # bool, int'in alt sınıfıdır; JSON'dan true/false gelirse reddet.
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        number = int(value)
        if number < 0 or number > COORD_MAX:
            return None
        values.append(number)
    return values


class WhiteboardStore:
    def __init__(self) -> None:
        self._boards: dict[int, Board] = {}

    def board(self, channel_id: int) -> Board:
        return self._boards.setdefault(channel_id, Board())

    def drop(self, channel_id: int) -> None:
        self._boards.pop(channel_id, None)

    def snapshot(self, channel_id: int) -> list[dict]:
        board = self._boards.get(channel_id)
        if not board:
            return []
        return [stroke.to_payload() for stroke in board.strokes.values()]

    def apply_stroke(self, channel_id: int, user_id: int, data: dict) -> tuple[dict, list[str]] | None:
        """Çizgi parçasını tahtaya ekler.

        Başarılıysa (diğer katılımcılara yayınlanacak mesaj, düşürülen eski çizgi id'leri)
        döner. Geçersiz ya da başkasına ait bir çizgiye ekleme denemesi None döner.
        """
        stroke_id = data.get("id")
        points = parse_points(data.get("points"))
        done = data.get("done") is True
        if not isinstance(stroke_id, str) or not _STROKE_ID.match(stroke_id) or points is None:
            return None

        board = self.board(channel_id)
        stroke = board.strokes.get(stroke_id)
        if stroke is None:
            tool = data.get("tool")
            color = data.get("color")
            size = data.get("size")
            if tool not in TOOLS or not isinstance(color, str) or not _COLOR.match(color):
                return None
            if isinstance(size, bool) or not isinstance(size, (int, float)):
                return None
            size = int(size)
            if size < MIN_SIZE or size > MAX_SIZE:
                return None
            stroke = Stroke(id=stroke_id, user_id=user_id, tool=tool, color=color.lower(), size=size)
            board.strokes[stroke_id] = stroke
        elif stroke.user_id != user_id or stroke.done:
            return None

        room = MAX_POINTS_PER_STROKE - stroke.point_count
        if room <= 0:
            points = array("H")
        elif len(points) // 2 > room:
            points = points[: room * 2]
        stroke.points.extend(points)
        board.total_points += len(points) // 2
        if done:
            stroke.done = True

        evicted = self._evict(board, keep=stroke_id)
        message = {
            "type": "wb-stroke",
            "id": stroke.id,
            "user_id": user_id,
            "tool": stroke.tool,
            "color": stroke.color,
            "size": stroke.size,
            "points": points.tolist(),
            "done": stroke.done,
        }
        return message, evicted

    def _evict(self, board: Board, keep: str) -> list[str]:
        evicted: list[str] = []
        while (
            board.total_points > MAX_POINTS_PER_BOARD or len(board.strokes) > MAX_STROKES_PER_BOARD
        ) and len(board.strokes) > 1:
            oldest_id = next(iter(board.strokes))
            if oldest_id == keep:
                break
            oldest = board.strokes.pop(oldest_id)
            board.total_points -= oldest.point_count
            evicted.append(oldest_id)
        return evicted

    def clear(self, channel_id: int) -> bool:
        board = self._boards.get(channel_id)
        if not board or not board.strokes:
            return False
        board.strokes.clear()
        board.total_points = 0
        return True

    def undo(self, channel_id: int, user_id: int) -> str | None:
        """Kullanıcının tahtadaki en son çizgisini kaldırır."""
        board = self._boards.get(channel_id)
        if not board:
            return None
        for stroke_id in reversed(board.strokes):
            stroke = board.strokes[stroke_id]
            if stroke.user_id == user_id:
                del board.strokes[stroke_id]
                board.total_points -= stroke.point_count
                return stroke_id
        return None


class MessageRateLimiter:
    """Bağlantı başına basit token bucket: çizim akışı sunucuyu boğamasın."""

    def __init__(self, rate_per_second: float = 40.0, burst: float = 80.0) -> None:
        self._rate = rate_per_second
        self._burst = burst
        self._tokens = burst
        self._updated = time.monotonic()

    def allow(self) -> bool:
        now = time.monotonic()
        self._tokens = min(self._burst, self._tokens + (now - self._updated) * self._rate)
        self._updated = now
        if self._tokens < 1:
            return False
        self._tokens -= 1
        return True


whiteboard_store = WhiteboardStore()

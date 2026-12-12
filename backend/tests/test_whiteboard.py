from __future__ import annotations

import unittest
from unittest.mock import AsyncMock, patch

from app.core import whiteboard
from app.core.routers.voice import _handle_whiteboard_message
from app.core.whiteboard import MessageRateLimiter, WhiteboardStore, parse_points


def stroke(stroke_id: str, points: list[int], *, done: bool = False, **extra) -> dict:
    payload = {
        "type": "wb-stroke",
        "id": stroke_id,
        "tool": "pen",
        "color": "#FF0000",
        "size": 4,
        "points": points,
        "done": done,
    }
    payload.update(extra)
    return payload


class WhiteboardStoreTests(unittest.TestCase):
    def test_stroke_is_built_from_chunks_and_snapshotted(self):
        store = WhiteboardStore()
        first = store.apply_stroke(1, 7, stroke("a", [0, 0, 10, 10]))
        second = store.apply_stroke(1, 7, stroke("a", [20, 20], done=True))

        self.assertIsNotNone(first)
        self.assertIsNotNone(second)
        message, evicted = second
        self.assertEqual(message["points"], [20, 20])
        self.assertTrue(message["done"])
        self.assertEqual(message["color"], "#ff0000")
        self.assertEqual(evicted, [])
        self.assertEqual(
            store.snapshot(1),
            [{
                "id": "a",
                "user_id": 7,
                "tool": "pen",
                "color": "#ff0000",
                "size": 4,
                "points": [0, 0, 10, 10, 20, 20],
                "done": True,
            }],
        )

    def test_invalid_payloads_are_rejected(self):
        store = WhiteboardStore()
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 0, 1])))  # tek sayıda değer
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 10_001])))  # sınır dışı
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, -1])))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [True, 0])))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("bad id!", [0, 0])))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 0], color="red")))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 0], tool="bucket")))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 0], size=500)))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [0, 0] * 300)))  # parça çok büyük
        self.assertEqual(store.snapshot(1), [])

    def test_other_users_cannot_extend_or_reopen_a_stroke(self):
        store = WhiteboardStore()
        store.apply_stroke(1, 7, stroke("a", [0, 0]))
        self.assertIsNone(store.apply_stroke(1, 8, stroke("a", [5, 5])))
        store.apply_stroke(1, 7, stroke("a", [1, 1], done=True))
        self.assertIsNone(store.apply_stroke(1, 7, stroke("a", [2, 2])))
        self.assertEqual(store.snapshot(1)[0]["points"], [0, 0, 1, 1])

    def test_eraser_strokes_are_shared_like_pen_strokes(self):
        store = WhiteboardStore()
        result = store.apply_stroke(1, 8, stroke("e", [3, 3], tool="eraser"))
        self.assertIsNotNone(result)
        self.assertEqual(result[0]["tool"], "eraser")

    def test_undo_removes_only_own_latest_stroke(self):
        store = WhiteboardStore()
        store.apply_stroke(1, 7, stroke("a", [0, 0], done=True))
        store.apply_stroke(1, 8, stroke("b", [0, 0], done=True))
        store.apply_stroke(1, 7, stroke("c", [0, 0], done=True))

        self.assertEqual(store.undo(1, 7), "c")
        self.assertEqual(store.undo(1, 7), "a")
        self.assertIsNone(store.undo(1, 7))
        self.assertEqual([item["id"] for item in store.snapshot(1)], ["b"])

    def test_clear_and_drop(self):
        store = WhiteboardStore()
        self.assertFalse(store.clear(1))
        store.apply_stroke(1, 7, stroke("a", [0, 0]))
        self.assertTrue(store.clear(1))
        self.assertEqual(store.snapshot(1), [])
        store.apply_stroke(1, 7, stroke("a", [0, 0]))
        store.drop(1)
        self.assertEqual(store.snapshot(1), [])

    def test_oldest_strokes_are_evicted_when_board_is_full(self):
        store = WhiteboardStore()
        with patch.object(whiteboard, "MAX_POINTS_PER_BOARD", 4):
            store.apply_stroke(1, 7, stroke("a", [0, 0, 1, 1], done=True))
            store.apply_stroke(1, 7, stroke("b", [0, 0, 1, 1], done=True))
            _, evicted = store.apply_stroke(1, 7, stroke("c", [0, 0], done=True))
        self.assertEqual(evicted, ["a"])
        self.assertEqual([item["id"] for item in store.snapshot(1)], ["b", "c"])

    def test_points_per_stroke_are_capped(self):
        store = WhiteboardStore()
        with patch.object(whiteboard, "MAX_POINTS_PER_STROKE", 3):
            store.apply_stroke(1, 7, stroke("a", [0, 0, 1, 1]))
            message, _ = store.apply_stroke(1, 7, stroke("a", [2, 2, 3, 3]))
        self.assertEqual(message["points"], [2, 2])
        self.assertEqual(store.snapshot(1)[0]["points"], [0, 0, 1, 1, 2, 2])

    def test_parse_points_accepts_float_coordinates(self):
        self.assertEqual(parse_points([1.7, 2.2]).tolist(), [1, 2])


class RateLimiterTests(unittest.TestCase):
    def test_burst_is_limited(self):
        limiter = MessageRateLimiter(rate_per_second=0.0001, burst=3)
        self.assertEqual([limiter.allow() for _ in range(5)], [True, True, True, False, False])


class WhiteboardSocketTests(unittest.IsolatedAsyncioTestCase):
    async def test_stroke_is_broadcast_to_others_and_sync_returns_state(self):
        socket = AsyncMock()
        store = WhiteboardStore()
        with (
            patch("app.core.routers.voice.whiteboard_store", store),
            patch("app.core.routers.voice.voice_manager") as manager,
        ):
            manager.broadcast = AsyncMock()
            await _handle_whiteboard_message(5, 7, "alice", "wb-stroke", stroke("a", [1, 2]), socket)
            manager.broadcast.assert_awaited_once()
            args, kwargs = manager.broadcast.call_args
            self.assertEqual(args[0], 5)
            self.assertEqual(args[1]["points"], [1, 2])
            self.assertEqual(kwargs, {"exclude_user_id": 7})

            await _handle_whiteboard_message(5, 7, "alice", "wb-sync", {}, socket)
            socket.send_json.assert_awaited_once()
            state = socket.send_json.call_args.args[0]
            self.assertEqual(state["type"], "wb-state")
            self.assertEqual(state["strokes"][0]["id"], "a")

            manager.broadcast.reset_mock()
            await _handle_whiteboard_message(5, 8, "bob", "wb-clear", {}, socket)
            manager.broadcast.assert_awaited_once_with(
                5, {"type": "wb-clear", "user_id": 8, "username": "bob"}
            )


if __name__ == "__main__":
    unittest.main()


class WhiteboardVoiceSocketIntegrationTests(unittest.TestCase):
    """Gerçek ses kanalı WebSocket'i üzerinden iki kullanıcının ortak tahtayı paylaşması."""

    def setUp(self):
        from fastapi import FastAPI
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from sqlalchemy.pool import StaticPool

        from app.core.models import Channel, ChannelType, Server, ServerMember, User
        from app.core.routers import voice
        from app.database import Base

        self.engine = create_engine(
            "sqlite+pysqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        with self.Session() as db:
            alice = User(username="alice", email="alice@test", hashed_password="x")
            bob = User(username="bob", email="bob@test", hashed_password="x")
            db.add_all([alice, bob])
            db.flush()
            server = Server(name="Tahta", owner_id=alice.id)
            db.add(server)
            db.flush()
            db.add(ServerMember(server_id=server.id, user_id=bob.id))
            channel = Channel(server_id=server.id, name="Ses", type=ChannelType.VOICE)
            db.add(channel)
            db.commit()
            self.alice_id, self.bob_id, self.channel_id = alice.id, bob.id, channel.id

        self.store = WhiteboardStore()
        self.patches = [
            patch.object(voice, "SessionLocal", self.Session),
            patch.object(voice, "whiteboard_store", self.store),
            patch.object(voice, "voice_manager", voice.VoiceConnectionManager()),
            patch.object(voice, "_voice_state_listener", None),
        ]
        for active_patch in self.patches:
            active_patch.start()
        app = FastAPI()
        app.include_router(voice.router)
        from fastapi.testclient import TestClient

        self.client = TestClient(app)

    def tearDown(self):
        for active_patch in reversed(self.patches):
            active_patch.stop()
        self.engine.dispose()

    def _url(self, user_id: int) -> str:
        from app.core.auth import create_access_token

        return f"/channels/{self.channel_id}/voice?token={create_access_token(user_id)}"

    @staticmethod
    def _receive_until(socket, message_type: str) -> dict:
        for _ in range(10):
            message = socket.receive_json()
            if message.get("type") == message_type:
                return message
        raise AssertionError(f"{message_type} gelmedi")

    def test_two_users_share_board_and_it_is_dropped_when_room_empties(self):
        with self.client.websocket_connect(self._url(self.alice_id)) as alice:
            self._receive_until(alice, "peers")
            with self.client.websocket_connect(self._url(self.bob_id)) as bob:
                self._receive_until(bob, "peers")
                self._receive_until(alice, "peer-joined")

                alice.send_json(stroke("s1", [100, 200, 300, 400], done=True))
                relayed = self._receive_until(bob, "wb-stroke")
                self.assertEqual(relayed["user_id"], self.alice_id)
                self.assertEqual(relayed["points"], [100, 200, 300, 400])

                # Bob, Alice'in çizgisini silgiyle siler; Alice de bunu canlı görür.
                bob.send_json(stroke("e1", [150, 250], tool="eraser", done=True))
                erased = self._receive_until(alice, "wb-stroke")
                self.assertEqual(erased["tool"], "eraser")

                bob.send_json({"type": "wb-sync"})
                state = self._receive_until(bob, "wb-state")
                self.assertEqual([item["id"] for item in state["strokes"]], ["s1", "e1"])

                bob.send_json({"type": "wb-clear"})
                cleared = self._receive_until(alice, "wb-clear")
                self.assertEqual(cleared["username"], "bob")
                self.assertEqual(self.store.snapshot(self.channel_id), [])

                alice.send_json(stroke("s2", [1, 1], done=True))
                self._receive_until(bob, "wb-stroke")
            self.assertEqual(len(self.store.snapshot(self.channel_id)), 1)
        # Son kişi de ayrılınca tahta bellekten silinir.
        self.assertEqual(self.store.snapshot(self.channel_id), [])

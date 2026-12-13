from types import SimpleNamespace

import pytest

from app import deps
from app.errors import ApiError


class FakeRedis:
    def __init__(self):
        self.counts = {}

    def pipeline(self):
        redis = self

        class Pipe:
            def __init__(self):
                self.ops = []

            def incr(self, key):
                self.ops.append(key)

            def expire(self, key, ttl):
                pass

            def execute(self):
                key = self.ops[-1]
                redis.counts[key] = redis.counts.get(key, 0) + 1
                return [redis.counts[key], True]

        return Pipe()


@pytest.fixture
def fake(monkeypatch):
    redis = FakeRedis()
    monkeypatch.setattr(deps, "get_redis", lambda: redis)
    monkeypatch.setattr(deps, "get_settings", lambda: SimpleNamespace(daily_edit_limit=2))
    return redis


def test_edit_quota_blocks_after_the_daily_limit(fake):
    user = SimpleNamespace(id="u1")
    request = SimpleNamespace(client=None)
    deps.enforce_edit_quota(request, user)
    deps.enforce_edit_quota(request, user)
    with pytest.raises(ApiError) as err:
        deps.enforce_edit_quota(request, user)
    assert err.value.code == "RATE_LIMITED"
    assert "편집" in err.value.message


def test_edit_routes_use_the_quota():
    from app.routers import process

    edit = next(r for r in process.router.routes if r.path.endswith("/edit"))
    assert deps.enforce_edit_quota in [d.call for d in edit.dependant.dependencies]

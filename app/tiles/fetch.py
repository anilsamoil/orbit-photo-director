"""One GET per layer, with a gap between layers. Tile templates are not fetched."""

import hashlib
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlparse

import requests

from app.tiles.errors import PackError

Transport = Callable[[str], bytes]


def https_transport(url: str) -> bytes:
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise PackError("fetch-scheme")
    try:
        response = requests.get(url, timeout=60)
        response.raise_for_status()
    except requests.RequestException as error:
        raise PackError("fetch-failed") from error
    return response.content


class Clock:
    def monotonic(self) -> float:
        import time

        return time.monotonic()

    def sleep(self, seconds: float) -> None:
        import time

        time.sleep(seconds)


@dataclass(frozen=True)
class FetchRecord:
    id: str
    url: str
    sha256: str
    byte_count: int
    monotonic_s: float


class SingleFetch:
    def __init__(self, transport: Transport, clock: Clock, min_gap_s: float) -> None:
        self._transport = transport
        self._clock = clock
        self._min_gap_s = min_gap_s
        self._seen: set[str] = set()
        self._last: float | None = None
        self.records: list[FetchRecord] = []

    def fetch(self, layer_id: str, url: str) -> bytes:
        if layer_id in self._seen:
            raise PackError("duplicate-fetch", layer=layer_id)
        now = self._clock.monotonic()
        if self._last is not None:
            wait = self._min_gap_s - (now - self._last)
            if wait > 0:
                self._clock.sleep(wait)
                now = self._clock.monotonic()
        body = self._transport(url)
        digest = hashlib.sha256(body).hexdigest()
        self._seen.add(layer_id)
        self._last = now
        self.records.append(
            FetchRecord(
                id=layer_id,
                url=url,
                sha256=digest,
                byte_count=len(body),
                monotonic_s=now,
            )
        )
        return body

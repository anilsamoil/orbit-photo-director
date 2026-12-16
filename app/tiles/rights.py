import json
import re
from dataclasses import dataclass
from pathlib import Path

from app.tiles.errors import PackError

POLICIES = frozenset({"baseline", "earth-pack", "detail", "durable", "session", "online"})
PERSISTED = frozenset({"durable", "detail", "earth-pack"})
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_REALEARTH_API = "https://realearth.ssec.wisc.edu/api/"
_REALEARTH_ENDPOINTS = (_REALEARTH_API + "image?", _REALEARTH_API + "latest?")
_PROSE_BLOCKS = (
    ("celestrak.org", "no CelesTrak request"),
    ("himawari8-dl.nict.go.jp", "himawari8-dl.nict.go.jp"),
    ("view.eumetsat.int", "view.eumetsat.int"),
    ("msg_fes:ir108", "msg_fes:ir108"),
    ("nominatim.openstreetmap.org", "Omitted on iOS"),
    ("live.ariss.org", "ARISS"),
    ("api.wheretheiss.at", "Where The ISS At"),
)


@dataclass(frozen=True)
class LayerRecord:
    id: str
    url: str | None
    minzoom: int
    maxzoom: int | None
    attribution: str
    storage_policy: str
    license: str
    terms_url: str
    retrieved: str
    bundling_allowed: bool
    enabled_on_ios: bool
    bulk_url: str | None = None


def load_catalogue(path: Path) -> list[LayerRecord]:
    if not path.is_file():
        raise PackError("unfilled-rights")
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise PackError("rights-malformed") from error
    if not isinstance(document, dict) or not isinstance(document.get("layers"), list):
        raise PackError("rights-malformed")
    layers = [_layer(raw) for raw in document["layers"]]
    ids = [layer.id for layer in layers]
    if len(ids) != len(set(ids)):
        raise PackError("rights-malformed")
    return layers


def may_bundle(layer: LayerRecord) -> bool:
    return layer.bundling_allowed


def may_prefetch(layer: LayerRecord) -> bool:
    return layer.storage_policy != "online"


def may_persist(layer: LayerRecord) -> bool:
    return layer.storage_policy in PERSISTED


def session_only(layer: LayerRecord) -> bool:
    return layer.storage_policy == "session" and not layer.bundling_allowed


def baseline_members(layers: list[LayerRecord]) -> list[LayerRecord]:
    return [
        layer
        for layer in layers
        if layer.storage_policy == "baseline" and layer.bundling_allowed and layer.enabled_on_ios
    ]


def is_raster(layer: LayerRecord) -> bool:
    return layer.url is not None and "{z}" in layer.url


def ios_request_allowed(url: str, layers: list[LayerRecord], sources_text: str) -> bool:
    if url.startswith(_REALEARTH_ENDPOINTS) and not any(
        layer.enabled_on_ios and layer.url and _same_source(url, layer.url) for layer in layers
    ):
        return False
    for layer in layers:
        if layer.enabled_on_ios or not layer.url:
            continue
        if _same_source(url, layer.url):
            return False
    for marker, prose in _PROSE_BLOCKS:
        if prose in sources_text and marker in url:
            return False
    return True


def _same_source(url: str, template: str) -> bool:
    brace = template.find("{")
    prefix = template if brace < 0 else template[:brace]
    return bool(prefix) and url.startswith(prefix)


def _layer(raw: object) -> LayerRecord:
    if not isinstance(raw, dict):
        raise PackError("rights-malformed")
    layer_id = raw.get("id")
    policy = raw.get("storage_policy")
    attribution = raw.get("attribution")
    license_text = raw.get("license")
    terms = raw.get("terms_url")
    retrieved = raw.get("retrieved")
    bundling = raw.get("bundling_allowed")
    enabled = raw.get("enabled_on_ios")
    if (
        not isinstance(layer_id, str)
        or not layer_id.strip()
        or policy not in POLICIES
        or not isinstance(attribution, str)
        or not attribution.strip()
        or not isinstance(license_text, str)
        or not license_text.strip()
        or not isinstance(terms, str)
        or not terms.strip()
        or not isinstance(retrieved, str)
        or not _DATE.match(retrieved)
        or not isinstance(bundling, bool)
        or not isinstance(enabled, bool)
    ):
        raise PackError("rights-malformed")
    minzoom = raw.get("minzoom", 0)
    maxzoom = raw.get("maxzoom")
    if not isinstance(minzoom, int) or isinstance(minzoom, bool):
        raise PackError("rights-malformed")
    if maxzoom is not None and (not isinstance(maxzoom, int) or isinstance(maxzoom, bool)):
        raise PackError("rights-malformed")
    url = raw.get("url")
    if url is not None and not isinstance(url, str):
        raise PackError("rights-malformed")
    bulk = raw.get("bulk_url")
    if bulk is not None and not isinstance(bulk, str):
        raise PackError("rights-malformed")
    return LayerRecord(
        id=layer_id.strip(),
        url=url,
        minzoom=minzoom,
        maxzoom=maxzoom,
        attribution=attribution.strip(),
        storage_policy=str(policy),
        license=license_text.strip(),
        terms_url=terms.strip(),
        retrieved=retrieved,
        bundling_allowed=bundling,
        enabled_on_ios=enabled,
        bulk_url=bulk,
    )

import json
import re
from dataclasses import dataclass
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_IDS, RASTER_IDS, VECTOR_ID

FIXTURE_SENTINEL = "FIXTURE-NOT-A-LICENCE"
_ESRI_MARKERS = ("esri", "arcgis", "arcgisonline")
_FIELD_LABELS = {
    "Source": "source",
    "Licence": "licence",
    "Credit": "credit",
    "Retrieved": "retrieved",
    "Attribution": "attribution",
}
_TEXT_FIELDS = ("source", "licence", "credit", "retrieved", "attribution")
_BASELINE_KEYS = frozenset(
    {
        "id",
        "policy",
        "kind",
        "attribution",
        "maxzoom",
        "source",
        "licence",
        "credit",
        "retrieved",
        "upstream",
        "bulk_url",
    }
)
_HEADING = re.compile(r"^##\s+(\S+)\s*$")
_FIELD = re.compile(r"^-\s+(Source|Licence|Credit|Retrieved|Attribution):\s*(.*)$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_KIND = {**dict.fromkeys(RASTER_IDS, "raster"), VECTOR_ID: "vector"}


@dataclass(frozen=True)
class LayerRecord:
    id: str
    kind: str
    attribution: str
    source: str
    licence: str
    credit: str
    retrieved: str
    maxzoom: int | None
    upstream: str | None
    bulk_url: str | None

    def texts(self) -> tuple[str, ...]:
        return (self.attribution, self.source, self.licence, self.credit, self.retrieved)


@dataclass(frozen=True)
class Rights:
    layers: dict[str, LayerRecord]
    left_out: tuple[str, ...]


def parse_rights(layers_path: Path, sources_path: Path) -> Rights:
    catalogue = _read_json(layers_path)
    sections = _read_sources(sources_path)
    if not isinstance(catalogue, dict) or not isinstance(catalogue.get("layers"), list):
        raise PackError("rights-malformed")
    baseline: list[dict[str, object]] = []
    for raw in catalogue["layers"]:
        if not isinstance(raw, dict) or not isinstance(raw.get("policy"), str):
            raise PackError("rights-malformed")
        if raw["policy"] != "baseline":
            continue
        _reject_esri(raw)
        baseline.append(raw)
    left_out = tuple(str(raw.get("id")) for raw in baseline if raw.get("id") not in BASELINE_IDS)
    selected = [raw for raw in baseline if raw.get("id") in BASELINE_IDS]
    if {raw.get("id") for raw in selected} != set(BASELINE_IDS):
        raise PackError("unfilled-rights")
    layers: dict[str, LayerRecord] = {}
    for raw in selected:
        record = _layer(raw)
        section = sections.get(record.id)
        if section is None:
            raise PackError("unfilled-rights")
        for field in _TEXT_FIELDS:
            if section.get(field) != getattr(record, field):
                raise PackError("rights-mismatch", field=field, layer=record.id)
        layers[record.id] = record
    return Rights(layers=layers, left_out=left_out)


def contains_fixture(rights: Rights) -> bool:
    for layer in rights.layers.values():
        if any(FIXTURE_SENTINEL in text for text in layer.texts()):
            return True
    return False


def _read_json(path: Path) -> object:
    if not path.is_file():
        raise PackError("unfilled-rights")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise PackError("rights-malformed") from error


def _read_sources(path: Path) -> dict[str, dict[str, str]]:
    if not path.is_file():
        raise PackError("unfilled-rights")
    sections: dict[str, dict[str, str]] = {}
    current: str | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        heading = _HEADING.match(line)
        if heading:
            current = heading.group(1)
            if current in sections:
                raise PackError("rights-malformed")
            sections[current] = {}
            continue
        field = _FIELD.match(line)
        if field and current is not None:
            key = _FIELD_LABELS[field.group(1)]
            if key in sections[current]:
                raise PackError("rights-malformed")
            sections[current][key] = field.group(2).strip()
    return sections


def _layer(raw: dict[str, object]) -> LayerRecord:
    unknown = set(raw) - _BASELINE_KEYS
    if unknown:
        raise PackError("rights-malformed")
    layer_id = raw.get("id")
    if layer_id not in BASELINE_IDS or raw.get("kind") != _KIND[str(layer_id)]:
        raise PackError("rights-malformed")
    values: dict[str, str] = {}
    for field in _TEXT_FIELDS:
        value = raw.get(field)
        if not isinstance(value, str) or not value.strip():
            raise PackError("unfilled-rights")
        values[field] = value.strip()
    if not _DATE.match(values["retrieved"]):
        raise PackError("rights-malformed")
    maxzoom = raw.get("maxzoom")
    if layer_id in RASTER_IDS:
        if not isinstance(maxzoom, int) or isinstance(maxzoom, bool):
            raise PackError("rights-malformed")
    elif maxzoom is not None and (not isinstance(maxzoom, int) or isinstance(maxzoom, bool)):
        raise PackError("rights-malformed")
    upstream = _optional_str(raw.get("upstream"))
    bulk_url = _optional_str(raw.get("bulk_url"))
    return LayerRecord(
        id=str(layer_id),
        kind=str(raw["kind"]),
        maxzoom=maxzoom if isinstance(maxzoom, int) else None,
        upstream=upstream,
        bulk_url=bulk_url,
        **values,
    )


def _optional_str(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise PackError("rights-malformed")
    return value.strip()


def _reject_esri(raw: dict[str, object]) -> None:
    for value in raw.values():
        if isinstance(value, str) and any(marker in value.casefold() for marker in _ESRI_MARKERS):
            raise PackError("esri-forbidden")

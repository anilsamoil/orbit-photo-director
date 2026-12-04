BASELINE_ZOOM_MIN = 0
BASELINE_ZOOM_MAX = 5
TILE_PX = 256
RASTER_COUNT = 2
ASSUMED_PAYLOAD_BYTES_PER_TILE = 25_000
WEB_MERCATOR_BOUNDS = "-180,-85.0511287798,180,85.0511287798"

RASTER_IDS = ("blue-marble", "black-marble-2016")
VECTOR_ID = "natural-earth"
BASELINE_IDS = (*RASTER_IDS, VECTOR_ID)


def xyz_tile_count(zoom_min: int, zoom_max: int) -> int:
    return sum(4**zoom for zoom in range(zoom_min, zoom_max + 1))


def tms_row(zoom: int, xyz_y: int) -> int:
    return (1 << zoom) - 1 - xyz_y


def xyz_y(zoom: int, row: int) -> int:
    return (1 << zoom) - 1 - row


def design_tile_payload_bytes() -> int:
    tiles = xyz_tile_count(BASELINE_ZOOM_MIN, BASELINE_ZOOM_MAX)
    return tiles * RASTER_COUNT * ASSUMED_PAYLOAD_BYTES_PER_TILE

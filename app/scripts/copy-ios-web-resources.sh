#!/bin/sh
set -eu

source_dir=$SCRIPT_INPUT_FILE_1
bundle_dir=$SCRIPT_OUTPUT_FILE_0
marker=__g1/build.json
native_dir=${SCRIPT_OUTPUT_FILE_1:-}
day=blue-marble-baseline.mbtiles
night=black-marble-2016-baseline.mbtiles
labels=natural-earth-lines-labels.geojson
map_pins=$source_dir/maps.sha256

# The selected Info.plist also supplies the map hashes to the native reader.
selected_map_pins() {
    python3 -I -B - "$SCRIPT_INPUT_FILE_2" "$night" "$day" "$labels" <<'PYTHON'
import plistlib
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
if not path.is_file() or path.is_symlink():
    sys.exit("error: Missing offline app plist.")
info = plistlib.loads(path.read_bytes())
if not isinstance(info, dict):
    sys.exit("error: Invalid offline app plist.")
if "SNAPMapSHA256" in info:
    pins = info["SNAPMapSHA256"]
    if not isinstance(pins, dict) or set(pins) != set(sys.argv[2:]):
        sys.exit("error: Invalid offline map selection.")
    for name in sorted(pins):
        digest = pins[name]
        if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
            sys.exit("error: Invalid offline map digest.")
        print(f"{digest}  {name}")
PYTHON
}

verify_maps() (
    cd "$1" || exit 1
    for file in "$night" "$day" "$labels"; do
        [ -f "$file" ] && [ ! -L "$file" ] || exit 1
    done
    extra=$(find . -mindepth 1 ! -name "$night" ! -name "$day" ! -name "$labels" -print -quit) || exit 1
    [ -z "$extra" ] || exit 1
    actual=$(/usr/bin/shasum -a 256 "$night" "$day" "$labels") || exit 1
    [ "$actual" = "$expected_maps" ] || exit 1
    printf '%s\n' "$actual" | /usr/bin/cmp -s - "$map_pins"
)

if [ "${SNAP_OFFLINE:-NO}" = YES ]; then
    if [ "$CONFIGURATION" = HostProof ] || [ "$native_dir" != "${bundle_dir%/*}/SNAPOffline" ] ||
        [ ! -f "$source_dir/dist-ios-native/inventory.json" ] ||
        [ ! -f "$source_dir/routes.json" ]; then
        echo 'error: Prepare the offline bundle before building the App scheme.' >&2
        exit 1
    fi
    link=$(find "$source_dir" -type l -print -quit)
    if [ -n "$link" ] || [ -L "$native_dir" ] || [ -L "$bundle_dir" ]; then
        echo 'error: Offline app resources cannot be symlinks.' >&2
        exit 1
    fi
    expected_maps=$(selected_map_pins)
    if [ -n "$expected_maps" ] || [ -e "$source_dir/maps" ] || [ -e "$map_pins" ]; then
        if [ ! -f "$map_pins" ] || ! verify_maps "$source_dir/maps"; then
            echo 'error: Invalid prepared baseline map.' >&2
            exit 1
        fi
    fi
    source_dir=$source_dir/dist-ios
fi

if [ "$CONFIGURATION" = HostProof ]; then
    if [ ! -f "$source_dir/$marker" ]; then
        echo 'error: Run node app/host-proof/build.mjs and python3 app/scripts/prepare-ios.py --host-proof.' >&2
        exit 1
    fi
elif [ -e "$source_dir/$marker" ] || [ -L "$source_dir/$marker" ] ||
    [ -e "$bundle_dir/$marker" ] || [ -L "$bundle_dir/$marker" ]; then
    echo 'error: HostProof marker found in standard iOS web resources.' >&2
    exit 1
fi

if [ ! -f "$source_dir/index.html" ]; then
    echo 'error: Run python3 app/scripts/prepare-ios.py for the selected configuration.' >&2
    exit 1
fi

if [ "${SNAP_OFFLINE:-NO}" = YES ]; then
    mkdir -p "$native_dir"
    /usr/bin/rsync -ac --delete --delete-excluded --include=/routes.json --include=/dist-ios-native/ \
        --include='/dist-ios-native/**' --include=/maps/ --include="/maps/$night" \
        --include="/maps/$day" --include="/maps/$labels" --exclude='*' "$SCRIPT_INPUT_FILE_1/" "$native_dir/"
    if [ -n "$expected_maps" ]; then
        verify_maps "$native_dir/maps" || { echo 'error: Map copy verification failed.' >&2; exit 1; }
    elif [ -e "$native_dir/maps" ] || [ -L "$native_dir/maps" ]; then
        echo 'error: Stale baseline map in app resources.' >&2
        exit 1
    fi
elif [ -d "$native_dir" ] && [ "$native_dir" = "${bundle_dir%/*}/SNAPOffline" ]; then
    rm -rf "$native_dir"
fi

mkdir -p "$bundle_dir"
/usr/bin/rsync -ac --delete "$source_dir/" "$bundle_dir/"

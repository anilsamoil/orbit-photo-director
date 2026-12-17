#!/bin/sh
set -eu

source_dir=$SCRIPT_INPUT_FILE_1
bundle_dir=$SCRIPT_OUTPUT_FILE_0
marker=__g1/build.json
native_dir=${SCRIPT_OUTPUT_FILE_1:-}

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
        --include='/dist-ios-native/**' --exclude='*' "$SCRIPT_INPUT_FILE_1/" "$native_dir/"
elif [ -d "$native_dir" ] && [ "$native_dir" = "${bundle_dir%/*}/SNAPOffline" ]; then
    rm -rf "$native_dir"
fi

mkdir -p "$bundle_dir"
/usr/bin/rsync -ac --delete "$source_dir/" "$bundle_dir/"

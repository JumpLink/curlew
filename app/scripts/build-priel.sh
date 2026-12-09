#!/bin/sh
# Builds Priel (libpriel-0 + Priel-0.typelib) into a directory `gjsify.ship.bundledTypelibs`
# can carry: app/prebuilds/priel-linux-<x64|arm64>.
#
#   app/scripts/build-priel.sh [<priel checkout>]
#
# Needs meson, gcc, gobject-introspection-devel, gtk4-devel, libadwaita-devel. CI runs it before
# `gjsify ship linux`; a developer needs it only to pack locally (`gjsify ship` refuses a
# bundledTypelibs directory that does not exist). Running the app or the tests needs nothing.
# Why flat copies: ship refuses symlinks and flattens the directory into lib/<name>/gi/, and the
# typelib records the soname (libpriel-0.so.0), so that name must be a real file.
set -eu
# Pinned: JumpLink/priel main at the time of writing. Bump together with the window seam.
PRIEL_REV=cff60f481227cd37daff34e965d07748ebcdf6c7
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "build-priel: unsupported architecture $(uname -m)" >&2; exit 2 ;;
esac
app=$(cd "$(dirname "$0")/.." && pwd)
out="$app/prebuilds/priel-linux-$arch"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
src=${1:-}
if [ -z "$src" ]; then
  src="$work/src"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 https://github.com/JumpLink/priel.git "$PRIEL_REV"
  git -C "$src" checkout -q FETCH_HEAD
fi
meson setup "$work/build" "$src" --prefix=/usr --libdir=lib --buildtype=release \
  -Dtests=false -Dexamples=false -Ddocumentation=false -Dvapi=disabled -Dintrospection=enabled
meson install -C "$work/build" --destdir "$work/root"
rm -rf "$out"
mkdir -p "$out"
cp -L "$work/root/usr/lib/libpriel-0.so.0" "$out/"
cp "$work/root/usr/lib/girepository-1.0/Priel-0.typelib" "$out/"
ls -la "$out"

#!/usr/bin/env bash
# Xcode 27's `swift build` ignores -Xswiftc -target for iOS and links as macOS.
# Rewrite swift-rs 1.0.7 invocations to --triple/--sdk, which succeed on this toolchain.
#
# swift-rs emits pairs: -Xswiftc -sdk -Xswiftc <path> -Xswiftc -target -Xswiftc <triple>
# and then looks for artifacts under <build-path>/arm64-apple-macosx/<config>/.
# --triple emits <build-path>/out/Products/<Config>-iphoneos/ instead, so symlink.
#
# Xcode 27 SwiftPM also internalizes @_cdecl exports in static products (nm: local
# 't' / "non-external (was a private external)"). Promote them with llvm-objcopy so
# Rust can link init_plugin_* / log_stdout / register_plugin / etc.
set -euo pipefail
REAL_SWIFT="${ASSISTANT_REAL_SWIFT:-/usr/bin/swift}"
if [[ "${1:-}" != "build" ]]; then
  exec "$REAL_SWIFT" "$@"
fi

args=("$@")
ios_triple=""
ios_sdk=""
build_path=""
configuration="release"
filtered=()
i=0
while (( i < ${#args[@]} )); do
  arg="${args[$i]}"
  case "$arg" in
    -Xswiftc)
      next="${args[$((i+1))]:-}"
      case "$next" in
        -sdk)
          ios_sdk="${args[$((i+3))]:-}"
          ((i+=4)) || true
          continue
          ;;
        -target)
          candidate="${args[$((i+3))]:-}"
          if [[ "$candidate" == *apple-ios* ]]; then
            ios_triple="$candidate"
          else
            filtered+=("$arg" "$next" "-Xswiftc" "$candidate")
          fi
          ((i+=4)) || true
          continue
          ;;
        *)
          filtered+=("$arg" "$next")
          ((i+=2)) || true
          continue
          ;;
      esac
      ;;
    -Xcc|-Xcxx)
      next="${args[$((i+1))]:-}"
      if [[ "$next" == --target=*apple-ios* ]]; then
        ((i+=2)) || true
        continue
      fi
      filtered+=("$arg" "$next")
      ((i+=2)) || true
      continue
      ;;
    --sdk)
      ios_sdk="${args[$((i+1))]:-}"
      ((i+=2)) || true
      continue
      ;;
    --arch)
      ((i+=2)) || true
      continue
      ;;
    --build-path)
      build_path="${args[$((i+1))]:-}"
      filtered+=("$arg" "$build_path")
      ((i+=2)) || true
      continue
      ;;
    -c)
      configuration="${args[$((i+1))]:-}"
      filtered+=("$arg" "$configuration")
      ((i+=2)) || true
      continue
      ;;
    --triple)
      exec "$REAL_SWIFT" "$@"
      ;;
    *)
      filtered+=("$arg")
      ((i+=1)) || true
      continue
      ;;
  esac
done

if [[ -z "$ios_triple" ]]; then
  exec "$REAL_SWIFT" "$@"
fi

rebuilt=(build --triple "$ios_triple")
if [[ -n "$ios_sdk" ]]; then
  rebuilt+=(--sdk "$ios_sdk")
fi
for ((j=1; j<${#filtered[@]}; j++)); do
  rebuilt+=("${filtered[$j]}")
done
if [[ "${ASSISTANT_SWIFT_SHIM_TRACE:-}" == "1" ]]; then
  echo "[swift-ios-shim] ${rebuilt[*]}" >&2
fi

set +e
"$REAL_SWIFT" "${rebuilt[@]}"
status=$?
set -e
if [[ $status -ne 0 ]]; then
  exit "$status"
fi

find_llvm_objcopy() {
  if [[ -n "${ASSISTANT_LLVM_OBJCOPY:-}" && -x "${ASSISTANT_LLVM_OBJCOPY}" ]]; then
    echo "$ASSISTANT_LLVM_OBJCOPY"
    return 0
  fi
  local sysroot host candidate
  sysroot="$(rustc --print sysroot 2>/dev/null || true)"
  host="$(rustc -vV 2>/dev/null | awk '/^host:/{print $2}')"
  if [[ -n "$sysroot" && -n "$host" ]]; then
    candidate="$sysroot/lib/rustlib/$host/bin/llvm-objcopy"
    if [[ -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  fi
  for candidate in /opt/homebrew/opt/llvm/bin/llvm-objcopy /usr/local/opt/llvm/bin/llvm-objcopy; do
    if [[ -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# Promote internalized @_cdecl symbols in a static archive for package $2.
globalize_cdecl_symbols() {
  local archive="$1"
  local package_name="$2"
  local objcopy="$3"
  [[ -f "$archive" ]] || return 0

  local syms
  syms="$(
    nm "$archive" | PACKAGE_NAME="$package_name" python3 -c '
import collections, os, sys

def norm(s: str) -> str:
    return "".join(c for c in s.lower() if c.isalnum())

def is_own_member(module: str, pkg: str) -> bool:
    m = norm(module)
    if not m:
        return False
    if m == pkg:
        return True
    # Product modules often drop the "tauri-plugin-" prefix (LocalLlm.o vs
    # tauri-plugin-local-llm) or use CamelCase of the trailing segment.
    if pkg.endswith(m) and len(m) >= 4:
        return True
    for prefix in ("tauriplugin", "tauri"):
        if pkg.startswith(prefix) and pkg[len(prefix):] == m:
            return True
    return False

pkg = norm(os.environ["PACKAGE_NAME"])
in_own = False
cands = []
occ = collections.Counter()
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.endswith(":"):
        header = line[:-1].rstrip(")")
        member = header.rsplit("(", 1)[-1]
        if member.endswith(".o"):
            in_own = is_own_member(member[:-2], pkg)
        continue
    parts = line.split()
    if len(parts) != 3:
        continue
    _addr, kind, name = parts
    occ[name] += 1
    if not in_own or kind != "t" or not name.startswith("_"):
        continue
    bare = name[1:]
    if (
        bare
        and not bare.startswith("_")
        and all(c.isalnum() or c == "_" for c in bare)
        and "block_copy_helper" not in bare
        and "block_destroy_helper" not in bare
    ):
        if name not in cands:
            cands.append(name)
for s in cands:
    if occ[s] <= 1:
        print(s)
'
  )"
  [[ -n "$syms" ]] || return 0

  local args=()
  while IFS= read -r sym; do
    [[ -n "$sym" ]] || continue
    args+=(--globalize-symbol="$sym")
  done <<< "$syms"
  if [[ "${ASSISTANT_SWIFT_SHIM_TRACE:-}" == "1" ]]; then
    echo "[swift-ios-shim] globalize $(basename "$archive"): ${syms//$'\n'/ }" >&2
  fi
  "$objcopy" "${args[@]}" "$archive" >/dev/null 2>&1 || true
  # llvm-objcopy rewrites members; refresh the archive index so ld can see them.
  ranlib "$archive" >/dev/null 2>&1 || true
}

if [[ -n "$build_path" ]]; then
  platform="iphoneos"
  if [[ "$ios_triple" == *simulator* ]]; then
    platform="iphonesimulator"
  fi
  config_dir="Release-$platform"
  if [[ "$configuration" == "debug" ]]; then
    config_dir="Debug-$platform"
  fi
  products="$build_path/out/Products/$config_dir"
  legacy="$build_path/arm64-apple-macosx/$configuration"
  if [[ -d "$products" ]]; then
    mkdir -p "$legacy"
    objcopy=""
    if objcopy="$(find_llvm_objcopy)"; then
      :
    else
      echo "[swift-ios-shim] warning: llvm-objcopy not found; @_cdecl symbols may stay internalized" >&2
      objcopy=""
    fi
    shopt -s nullglob
    for artifact in "$products"/lib*.a "$products"/*.a; do
      [[ -e "$artifact" ]] || continue
      base="$(basename "$artifact")"
      # libFoo.a -> Foo
      if [[ "$base" == lib*.a ]]; then
        pkg="${base#lib}"
        pkg="${pkg%.a}"
        if [[ -n "$objcopy" ]]; then
          globalize_cdecl_symbols "$artifact" "$pkg" "$objcopy"
        fi
      fi
      ln -sfn "$artifact" "$legacy/$base"
    done
    shopt -u nullglob
  fi
fi

exit 0

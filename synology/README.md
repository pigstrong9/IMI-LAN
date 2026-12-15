# IMI-LAN for Synology DSM 7

This directory contains the Synology DSM 7 native package integration. It reuses the patched go2rtc engine, gateway, QR helper, and web frontend already used by the fnOS package.

## Requirements

- DSM 7.2 or newer.
- Synology's official `Node.js_v22` package must be available from an enabled Package Center source. It is declared as a hard package dependency and DSM will not install IMI-LAN if the dependency cannot be resolved. Node.js 22 is used by the QR login helper.

## Supported build targets

| SPK | Synology architecture | Go target | Initial status |
| --- | --- | --- | --- |
| `imi-lan_<version>_x86_64.spk` | `x86_64` | `linux/amd64` | Primary target; DS1819+ |
| `imi-lan_<version>_armv8.spk` | `armv8` | `linux/arm64` | Build target; requires device validation |

The packages are separate because Synology explicitly advises against putting binaries for multiple CPU architectures into one SPK.

## Build locally

Requirements: Python 3.10+, Go, GNU patch, Pillow, and network access to GitHub/Go module proxies.

```bash
python synology/build.py --arch x86_64
python synology/build.py --arch armv8
```

Output is written to `synology/dist/`. The build script imports the existing `fpk/build.py` patch and compilation helpers so the Synology port does not maintain a second copy of the go2rtc patch series.

## DSM installation layout

- Program files: DSM package target directory (read-only during normal operation).
- Mutable configuration, credentials, and logs: `SYNOPKG_PKGVAR`.
- Web entry: `http://<NAS-LAN-IP>:1984`.
- go2rtc API (1986), RTSP (8554) and the QR helper (1985) are bound to loopback. Exposed on the LAN are the gateway on `1984/tcp` and WebRTC media on `8555/tcp` + `8555/udp` (browsers connect to WebRTC directly; the gateway only proxies HTTP/WS signalling).

### Initial password shown in Package Center

On a first-time installation, `scripts/postinst` writes a short installation summary to the path in `SYNOPKG_TEMP_LOGFILE`. DSM Package Center displays this message after installation, including the web address, username, and generated initial password.

The password display is deliberately independent of password creation:

- `config/access.pass` is created only if it is missing or empty.
- If package data is retained and the password file already exists, that existing password is still displayed after an install/reinstall.
- An upgrade (`SYNOPKG_PKG_STATUS=UPGRADE`) does not display the password and never replaces it.
- The password is not written to the normal service log.

The package data directory is retained across upgrades. Users should save the password displayed by Package Center and change it through the IMI-LAN web settings if desired.

The QR login helper requires Node.js 22. Because `Node.js_v22` is declared in `INFO` as a hard dependency, DSM must be able to install that package for the NAS model and architecture; if it is unavailable, the IMI-LAN package installation itself will be blocked.

## Validation policy

A successful cross-compile is not the same as a supported NAS. The x86_64 package is the first hardware target for DS1819+. ARMv8 remains a build target until install/start, QR login, camera discovery, WebRTC audio/video, PTZ, upgrade, reboot, and uninstall have been checked on at least one real ARMv8 DSM 7 device.

An unsigned SPK may be blocked by Package Center's publisher trust setting. Before manual installation, set **Package Center → Settings → General → Trust Level** to **Any publisher**, then restore your preferred trust setting after installation if desired.

Do not mark an architecture as hardware-tested based on CI alone.

# Synology port status

## CI build

The first GitHub Actions matrix build completed successfully for both targets on 2026-12-13:

- `x86_64`: SPK packaging and ELF architecture checks passed.
- `armv8`: SPK packaging and ELF architecture checks passed.

This was a cross-build/structural validation only. Neither artifact has yet been installed on a real DSM device, so neither architecture is marked hardware-verified.

## Device mapping

- DS1819+: Synology platform `denverton`, package family `x86_64`, Go target `linux/amd64`.
- ARMv8 family: package arch `armv8`, Go target `linux/arm64`; Synology lists `rtd1296`, `armada37xx`, `rtd1619`, and `rtd1619b` in this family.
- ARMv7 models such as `armada38x` are intentionally not included in the ARMv8 package.

## Remaining validation

1. Install on DS1819+ with DSM 7.
2. Confirm package user permissions, port registration, start/stop and boot recovery.
3. Test Node.js 22 dependency and QR login.
4. Test camera discovery, live WebRTC video/audio, PTZ, multi-view and H.265.
5. Test upgrade retention and uninstall/reinstall behavior.
6. Repeat the same test suite on at least one real ARMv8 DSM model before claiming ARMv8 device support.

## CI trigger check

`.github/workflows/synology.yml` triggers on pushes to `main` (path-filtered), pull requests touching the same paths, a daily schedule and `workflow_dispatch`; feature branches no longer trigger it on push.

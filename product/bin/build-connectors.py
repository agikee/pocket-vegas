"""Build multi-platform native PocketVegas connector binaries and .mcpb bundles."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]

TARGETS = {
    'darwin-arm64': ('aarch64-apple-darwin', False),
    'darwin-x86_64': ('x86_64-apple-darwin', False),
    'linux-x86_64': ('x86_64-unknown-linux-gnu.2.36', True),
    'linux-arm64': ('aarch64-unknown-linux-gnu.2.36', True),
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def build_target(slug: str, out_dir: Path) -> Path:
    triple, use_zig = TARGETS[slug]
    base_triple = triple.split('.')[0]
    if use_zig and shutil.which('cargo-zigbuild'):
        cmd = ['cargo', 'zigbuild', '--release', '-p', 'pv-connector', '--target', triple]
    else:
        cmd = ['cargo', 'build', '--release', '-p', 'pv-connector', '--target', base_triple]
    subprocess.run(cmd, cwd=ROOT, check=True)
    src = ROOT / 'target' / base_triple / 'release' / 'pocketvegas'
    dst = out_dir / f'pocketvegas-{slug}'
    shutil.copy2(src, dst)
    os.chmod(dst, 0o755)
    return dst


def maybe_sign_macos(bin_path: Path, sign_identity: str | None) -> bool:
    if not sign_identity or platform.system() != 'Darwin':
        return False
    subprocess.run(
        [
            'codesign',
            '--force',
            '--options',
            'runtime',
            '--timestamp',
            '--sign',
            sign_identity,
            str(bin_path),
        ],
        check=True,
    )
    subprocess.run(['codesign', '--verify', '--strict', '--verbose=2', str(bin_path)], check=True)
    return True


def maybe_notarize_macos(bin_path: Path, notary_profile: str | None) -> bool:
    if not notary_profile or platform.system() != 'Darwin':
        return False
    zip_path = bin_path.with_suffix(bin_path.suffix + '.notary.zip')
    try:
        subprocess.run(
            ['ditto', '-c', '-k', '--keepParent', str(bin_path), str(zip_path)],
            check=True,
        )
        subprocess.run(
            [
                'xcrun',
                'notarytool',
                'submit',
                str(zip_path),
                '--keychain-profile',
                notary_profile,
                '--wait',
            ],
            check=True,
        )
    finally:
        zip_path.unlink(missing_ok=True)
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description='Build multi-platform PocketVegas connector binaries')
    parser.add_argument('--out-dir', default=str(ROOT / '.local' / 'connect'))
    parser.add_argument(
        '--targets',
        nargs='+',
        choices=[*TARGETS.keys(), 'darwin-universal'],
        default=['darwin-arm64', 'darwin-x86_64', 'linux-x86_64', 'linux-arm64'],
    )
    parser.add_argument(
        '--sign-identity',
        default=os.environ.get('PV_APPLE_SIGN_IDENTITY', '').strip() or None,
        help='Optional Apple Developer ID Application identity (or PV_APPLE_SIGN_IDENTITY env var)',
    )
    parser.add_argument(
        '--notary-profile',
        default=os.environ.get('PV_APPLE_NOTARY_PROFILE', '').strip() or None,
        help='Optional xcrun notarytool keychain profile (or PV_APPLE_NOTARY_PROFILE env var)',
    )
    args = parser.parse_args()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    wanted = list(args.targets)
    if 'darwin-universal' in wanted:
        for t in ('darwin-arm64', 'darwin-x86_64'):
            if t not in wanted:
                wanted.append(t)

    built: dict[str, Path] = {}
    signed: dict[str, bool] = {}
    notarized: dict[str, bool] = {}
    for slug in wanted:
        if slug == 'darwin-universal':
            continue
        built[slug] = build_target(slug, out_dir)

    if 'darwin-universal' in wanted and shutil.which('lipo'):
        uni = out_dir / 'pocketvegas-darwin-universal'
        subprocess.run(
            ['lipo', '-create', str(built['darwin-arm64']), str(built['darwin-x86_64']), '-output', str(uni)],
            check=True,
        )
        os.chmod(uni, 0o755)
        built['darwin-universal'] = uni

    for slug, bin_path in list(built.items()):
        if slug.startswith('darwin-'):
            signed[slug] = maybe_sign_macos(bin_path, args.sign_identity)
            if signed[slug]:
                notarized[slug] = maybe_notarize_macos(bin_path, args.notary_profile)

    host_slug = {
        ('Darwin', 'arm64'): 'darwin-arm64',
        ('Darwin', 'x86_64'): 'darwin-x86_64',
        ('Linux', 'x86_64'): 'linux-x86_64',
        ('Linux', 'aarch64'): 'linux-arm64',
    }.get((platform.system(), platform.machine()))
    host_bin = built.get(host_slug or '')
    if host_bin and host_bin.is_file():
        for slug, bin_path in list(built.items()):
            tmp = out_dir / f'.mcpb-{slug}'
            if tmp.exists():
                shutil.rmtree(tmp)
            subprocess.run([str(host_bin), 'build-mcpb', str(tmp), str(bin_path)], check=True)
            shutil.copy2(tmp / 'pocketvegas.mcpb', out_dir / f'pocketvegas-{slug}.mcpb')
            shutil.rmtree(tmp)

    summary = {
        slug: {
            'path': str(p),
            'sha256': sha256_file(p),
            'size': p.stat().st_size,
            'signed': signed.get(slug, False),
            'notarized': notarized.get(slug, False),
        }
        for slug, p in built.items()
    }
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()

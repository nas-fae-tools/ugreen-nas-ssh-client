"""Download release assets for the Windows upgrade regression (read-only gh access)."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess


TAG = re.compile(r'v(\d+\.\d+(?:\.\d+)?)', re.ASCII)


def parts(tag):
    if not TAG.fullmatch(tag):
        raise ValueError(f'Unsupported release tag: {tag}')
    return tuple(map(int, tag[1:].split('.')))


def previous_release(releases, tag):
    return max((r for r in releases if not r['draft'] and not r['prerelease'] and TAG.fullmatch(r['tag_name'])
                and parts(r['tag_name']) < parts(tag)), key=lambda r: parts(r['tag_name']))


def exe(version):
    return f'NAS-SSH-Client-v{version}.exe'


def release_exe(release):
    name = exe(release['tag_name'][1:])
    return next(a for a in release['assets'] if a['name'] in (name, 'ugreen-' + name))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dir', type=Path, required=True)
    parser.add_argument('--tag', help='Signed candidate release tag (defaults to the latest published release)')
    args = parser.parse_args()
    args.dir.mkdir(parents=True, exist_ok=True)
    repo = os.environ['GITHUB_REPOSITORY']
    api = f'repos/{repo}/releases'

    def gh_json(*argv):
        return json.loads(subprocess.check_output(['gh', 'api', *argv], encoding='utf-8'))

    tag = args.tag or gh_json(f'{api}/latest')['tag_name']
    parts(tag)
    pages = gh_json('--paginate', '--slurp', f'{api}?per_page=100')
    releases = {release['tag_name']: release for page in pages for release in page}
    previous = previous_release(releases.values(), tag)
    version = tag[1:]
    old = previous['tag_name'][1:]
    digest = release_exe(previous)['digest']
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest or ''):
        raise ValueError(f'Release {old} has no SHA-256 digest for its official EXE')

    def download(tag, *patterns):
        argv = ['gh', 'release', 'download', tag, '--repo', repo, '--dir', str(args.dir)]
        for pattern in patterns:
            argv.extend(['--pattern', pattern])
        subprocess.run(argv, check=True)

    pins = json.loads(Path(__file__).with_name('upgrade_baselines.json').read_text(encoding='utf-8'))
    for baseline in sorted(set(pins) | {old}, key=lambda v: parts('v' + v)):
        if parts('v' + baseline) < parts(tag):
            download('v' + baseline, release_exe(releases['v' + baseline])['name'])
    assets = [exe(version), 'latest.json']
    if parts(tag) >= (2, 39):
        assets.append('compatibility-latest.json')
    download(tag, *assets)
    manifest = json.loads((args.dir / 'latest.json').read_text(encoding='utf-8'))
    if manifest['version'] != version:
        raise ValueError('Release tag and signed manifest version differ')
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        print(f'version={version}', f'previous={old}', f'previous_hash={digest[7:]}', sep='\n', file=output)


if __name__ == '__main__':
    main()

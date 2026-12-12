"""Critical NAS services remain running during volume occupancy cleanup."""
import ast
import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'source'))
from ssh_core import Session
from tools_safety import volume_service_protection

CRITICAL = (
    'ssh.service', 'nginx.service', 'gateway_serv.service', 'entry_serv.service',
    'nasagent_serv.service', 'net_serv.service', 'ctl_serv.service', 'ugos_serv.service',
    'ugbus.service', 'redis-server.service', 'storage_serv.service',
)


def session(unit='demo.service'):
    s = Session('protection-test', 'NAS', 'offline-test-nas', 22, 'fixture', 'fixture', None, None)
    s.conn = SimpleNamespace(run=AsyncMock(), is_closed=lambda: False)
    s.volume_scans['scan'] = {'mount': '/volume1', 'device': '253:1', 'scanned_at': time.time(),
        'complete': True, 'services': [{'unit': unit}], 'sessions': [], 'nfs': {}}
    s.volume_recovery = AsyncMock(return_value=[])
    s._save_recovery = AsyncMock()
    s._sudo_run = AsyncMock()
    s._tool_run = AsyncMock()
    return s


class ProtectedServicesTests(unittest.IsolatedAsyncioTestCase):
    async def test_no_volume_one_chooses_first_real_mount_and_filters_recovery(self):
        s = session()
        mounts = [{'target': p, 'source': '/dev/test', 'maj:min': '253:2'} for p in ('/home', '/volume10', '/volume2')]
        s._tool_run.side_effect = lambda cmd: json.dumps({'filesystems': mounts}) if cmd.startswith('findmnt -J') else ''
        s._sudo_run.return_value = SimpleNamespace(stdout='', stderr='', returncode=0)
        wanted = dict(unit='ok.service', mount='/volume2', device='253:2')
        s.volume_recovery.return_value = [wanted, dict(wanted, mount='/volume10'), dict(wanted, device='253:5')]
        result = await s.volume_occupants('')
        self.assertEqual(result['mounts'], ['/volume2', '/volume10'])
        self.assertEqual(result['mount'], '/volume2')
        self.assertEqual(result['recovery'], [wanted])

    async def test_login_scope_never_stops(self):
        s = session('session-42.scope')
        self.assertFalse((await s.volume_service_ctl('session-42.scope', 'stop', '/volume1', 'scan'))['ok'])
        s._tool_run.assert_not_awaited()
        s.volume_recovery.assert_not_awaited()

    async def test_recovery_requires_same_volume_device_and_operation(self):
        for unit in ('demo.service', 'nfs:exports'):
            old = dict(unit=unit, mount='/volume1', device='253:1', stopped_at=123, entries=[])
            for changed, device in [({'mount':'/volume2'},'253:1'),({'device':'253:2'},'253:1'),
                                    ({'stopped_at':456},'253:1'),({},'253:8')]:
                s = session(unit)
                s.volume_scans['scan']['recovery'] = [old]
                s.volume_recovery.return_value = [dict(old, **changed)]
                s._tool_run.return_value = device
                result = await s.volume_service_ctl(unit, 'start', '/volume1', 'scan')
                self.assertFalse(result['ok'], result)
                self.assertTrue(all(c.args[0].startswith('findmnt ') for c in s._tool_run.call_args_list))

    async def test_every_critical_unit_rejects_direct_stop_before_remote_access(self):
        units = CRITICAL + ('sshd.service', 'redis.service', 'systemd-networkd.service',
                            'ssh@alternate.service', 'redis-server@cache.service', 'ctl_serv@backup.service')
        for unit in units:
            with self.subTest(unit=unit):
                s = session(unit)
                result = await s.volume_service_ctl(unit, 'stop', '/volume1', 'scan')
                self.assertFalse(result['ok'], result)
                self.assertIn('禁止停用', result['msg'])
                self.assertIn(unit, result['msg'])
                s._sudo_run.assert_not_awaited()
                s._tool_run.assert_not_awaited()
                s.volume_recovery.assert_not_awaited()
                s._save_recovery.assert_not_awaited()

    async def test_scan_retains_critical_occupants_with_protection_reasons(self):
        units = CRITICAL + ('demo.service',)
        s = session()
        async def command(cmd):
            if cmd.startswith('findmnt -J'):
                return json.dumps({'filesystems': [{'source': '/dev/dm-1', 'target': '/volume1', 'maj:min': '253:1'}]})
            if cmd.startswith('for p in '):
                return ''.join(f'PID:{1000+i}\n{unit[:-8]}\nCGROUP\n0::/system.slice/{unit}\nEND\n' for i, unit in enumerate(units))
            return ''
        async def sudo(cmd):
            out = ' '.join(str(1000+i) for i in range(len(units))) if 'fuser -m' in cmd else ''
            return SimpleNamespace(stdout=out, stderr='', returncode=0)
        s._tool_run.side_effect = command
        s._sudo_run.side_effect = sudo
        scan = await s.volume_occupants('/volume1')
        self.assertTrue(scan['ok'], scan)
        self.assertTrue(scan['complete'])
        self.assertEqual(scan['total'], len(units))
        self.assertEqual(scan['inspected'], len(units))
        rows = {x['unit']: x for x in scan['services']}
        for unit in CRITICAL:
            self.assertTrue(rows[unit]['protected'], unit)
            self.assertTrue(rows[unit]['protection_reason'], unit)
            self.assertEqual(rows[unit]['count'], 1)
        self.assertFalse(rows['demo.service']['protected'])

    async def test_alias_cannot_hide_protected_real_name_or_alias_name(self):
        for identity in ('Id=ctl_serv.service\nNames=maintenance.service ctl_serv.service\n',
                         'Id=cache-engine.service\nNames=cache-engine.service redis-server.service\n'):
            with self.subTest(identity=identity):
                s = session('maintenance.service')
                s._tool_run.side_effect = ['253:1', identity]
                result = await s.volume_service_ctl('maintenance.service', 'stop', '/volume1', 'scan')
                self.assertFalse(result['ok'], result)
                self.assertIn('已保护', result['msg'])
                s._save_recovery.assert_not_awaited()
                self.assertFalse(any(c.args[0].startswith('systemctl stop') for c in s._tool_run.call_args_list))

    async def test_unknown_unit_identity_never_sends_stop_or_writes_recovery(self):
        for identity in ('', 'Names=demo.service\n'):
            s = session()
            s._tool_run.side_effect = ['253:1', identity]
            result = await s.volume_service_ctl('demo.service', 'stop', '/volume1', 'scan')
            self.assertFalse(result['ok'], result)
            self.assertIn('真实名称', result['msg'])
            s._save_recovery.assert_not_awaited()
            self.assertEqual(s._tool_run.await_count, 2)

    async def test_noncritical_service_still_stops_with_recovery_saved_first(self):
        s = session()
        events = []
        states = iter(('active', 'inactive'))
        async def command(cmd):
            events.append(cmd)
            if cmd.startswith('findmnt '): return '253:1'
            if cmd.startswith('systemctl show -p Id'): return 'Id=demo.service\nNames=demo.service demo-alias.service\n'
            if cmd.startswith('systemctl show -p ActiveState'): return next(states)
            return ''
        async def save(record): events.append('saved:' + record['status'])
        s._tool_run.side_effect = command
        s._save_recovery.side_effect = save
        result = await s.volume_service_ctl('demo.service', 'stop', '/volume1', 'scan')
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['changed'])
        self.assertLess(events.index('saved:pending'), events.index('systemctl stop demo.service'))
        self.assertEqual(events[-1], 'saved:stopped')

    async def test_old_critical_service_records_can_be_restored_but_require_record(self):
        for unit in CRITICAL:
            with self.subTest(unit=unit):
                s = session(unit)
                s.volume_recovery.return_value = [{'unit': unit, 'status': 'stopped'}]
                s._tool_run.side_effect = ['', 'active', '']
                result = await s.volume_service_ctl(unit, 'start')
                self.assertTrue(result['ok'], result)
                calls = [c.args[0] for c in s._tool_run.call_args_list]
                self.assertEqual(calls[0], 'systemctl start ' + unit)
                self.assertTrue(calls[-1].startswith('rm -- /var/lib/ugreen-nssh-tools/recovery/'))
                s = session(unit)
                result = await s.volume_service_ctl(unit, 'start')
                self.assertFalse(result['ok'])
                s._tool_run.assert_not_awaited()

    async def test_failed_critical_service_restart_retains_recovery(self):
        s = session('ctl_serv.service')
        s.volume_recovery.return_value = [{'unit': 'ctl_serv.service', 'status': 'stopped'}]
        s._tool_run.side_effect = ['', 'failed']
        result = await s.volume_service_ctl('ctl_serv.service', 'start')
        self.assertFalse(result['ok'])
        self.assertIn('保留恢复记录', result['msg'])
        self.assertFalse(any(c.args[0].startswith('rm ') for c in s._tool_run.call_args_list))

    async def test_http_stop_bypass_is_rejected_by_backend(self):
        from aiohttp import web
        tree = ast.parse((ROOT / 'source/main.py').read_text('utf-8-sig'))
        nodes = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                 and n.name in ('json_err', 'json_tool', 'api_volume_service')]
        s = session('ctl_serv.service')
        ns = {'web': web, 'get_session': lambda sid: s}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), '<tool-api>', 'exec'), ns)
        req = SimpleNamespace(query={'sid': s.sid, 'token': s.tool_token, 'unit': 'ctl_serv.service',
                                     'action': 'stop', 'mount': '/volume1', 'scan_id': 'scan'})
        res = await ns['api_volume_service'](req)
        data = json.loads(res.body)
        self.assertFalse(data['ok'], data)
        self.assertIn('禁止停用', data['message'])
        s._tool_run.assert_not_awaited()
        s._sudo_run.assert_not_awaited()

    def test_ui_covers_same_critical_unit_names_as_backend(self):
        import re
        js = (ROOT / 'source/public/js/tool.js').read_text('utf8')
        names = json.loads('{' + re.search(r'const VOLUME_PROTECTED_SERVICES = \{(.*?)\n  \};', js, re.S)[1] + '}')
        for unit in CRITICAL + ('sshd.service', 'redis.service'):
            self.assertTrue(names.get(unit), unit)
            self.assertEqual(names[unit], volume_service_protection(unit))


if __name__ == '__main__':
    unittest.main()

"""Finding 02 checks using the real LMS functions without a server or database."""
import base64
import hashlib
import hmac
import io
import json
import os
from contextlib import redirect_stderr
from http.cookies import SimpleCookie
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from server import PortalHandler
import timesheet_sso


TEST_KEY = 'finding-02-local-fixture-key-never-deploy'
ISSUED_AT = 1800000000
DUMMY_QUERY_VALUE = 'finding-02-harmless-marker'


def signed_fixture(**overrides):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b'=')

    claims = {
        'iss': 'timesheet-api',
        'aud': 'shimentox-lms',
        'iat': ISSUED_AT,
        'exp': ISSUED_AT + 60,
        'jti': 'finding-02-validation-fixture',
        'email': 'synthetic-employee@example.invalid',
        'role': 'associate',
        **overrides,
    }
    message = b'.'.join(encode(json.dumps(part).encode()) for part in ({'alg': 'HS256'}, claims))
    signature = hmac.new(TEST_KEY.encode(), message, hashlib.sha256).digest()
    return b'.'.join((message, encode(signature))).decode()


def handler_fixture():
    handler = PortalHandler.__new__(PortalHandler)
    handler.command = 'GET'
    handler.request_version = 'HTTP/1.1'
    handler.client_address = ('127.0.0.1', 1)
    handler.path = f'/api/auth/timesheet?ticket={DUMMY_QUERY_VALUE}'
    handler.requestline = f'GET {handler.path} HTTP/1.1'
    handler.wfile = io.BytesIO()
    handler.client_ip = Mock(return_value='127.0.0.1')
    return handler


class Finding02Tests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            'LMS_SSO_SECRET': TEST_KEY,
            'LMS_BASE_PATH': '/lms',
            'LMS_COOKIE_SECURE': '1',
            'LMS_QUIET': '1',
        }, clear=True))
        self.enterContext(patch('server.connect', side_effect=AssertionError('Database access blocked')))
        self.enterContext(patch('socket.socket', side_effect=AssertionError('Socket creation blocked')))
        self.enterContext(patch('socket.getaddrinfo', side_effect=AssertionError('DNS lookup blocked')))

    def access_log(self, quiet):
        handler = handler_fixture()
        output = io.StringIO()
        with patch.dict(os.environ, {'LMS_QUIET': quiet}), redirect_stderr(output):
            handler.send_response(302)
        return output.getvalue()

    def test_f02_t03_current_access_log_includes_dummy_query(self):
        output = self.access_log('0')
        self.assertIn('/api/auth/timesheet', output)
        self.assertIn(DUMMY_QUERY_VALUE, output)

    def test_f02_t03_existing_quiet_mode_suppresses_request_log(self):
        self.assertEqual(self.access_log('1'), '')

    @unittest.skip('F02-T03 pending: redact the SSO query while access logging is enabled')
    def test_f02_t03_secure_access_log_excludes_dummy_query(self):
        output = self.access_log('0')
        self.assertIn('/api/auth/timesheet', output)
        self.assertNotIn(DUMMY_QUERY_VALUE, output)

    def test_f02_t04_accepts_through_expiry_clock_tolerance(self):
        # New verifier state for each case. Replay behavior belongs to Finding 03.
        for offset in (0, 60, 90):
            with self.subTest(offset=offset), patch.object(timesheet_sso, '_used', {}), patch(
                'timesheet_sso.time.time', return_value=ISSUED_AT + offset
            ):
                claims = timesheet_sso.verify_ticket(signed_fixture())
                self.assertTrue(claims.get('role') == 'associate')

    def test_f02_t04_rejects_expired_or_mismatched_tickets(self):
        for case, offset, overrides, key in (
            ('expired', 91, {}, TEST_KEY),
            ('issuer', 0, {'iss': 'unexpected-issuer'}, TEST_KEY),
            ('audience', 0, {'aud': 'unexpected-audience'}, TEST_KEY),
            ('signature', 0, {}, 'unrelated-fixture-key-at-least-32-characters'),
        ):
            with self.subTest(case=case), patch.object(timesheet_sso, '_used', {}), patch(
                'timesheet_sso.time.time', return_value=ISSUED_AT + offset
            ), patch.dict(os.environ, {'LMS_SSO_SECRET': key}):
                with self.assertRaises(timesheet_sso.SignInError):
                    timesheet_sso.verify_ticket(signed_fixture(**overrides))

    def callback_headers(self, secure, failure=False):
        handler = handler_fixture()
        db = Mock(spec=['begin', 'commit', 'rollback'])
        with patch.dict(os.environ, {'LMS_COOKIE_SECURE': secure}), patch(
            'timesheet_sso.sign_in',
            return_value=({}, 'dummy-session-marker', 28800),
            side_effect=timesheet_sso.SignInError('timesheet-expired') if failure else None,
        ):
            handler.timesheet_sign_in(db, None, {'ticket': [DUMMY_QUERY_VALUE]})
        status, *headers = handler.wfile.getvalue().decode('ascii').split('\r\n')
        self.assertEqual(status.split()[1], '302')
        return dict(line.split(': ', 1) for line in headers if line)

    def test_f02_t05_success_redirect_headers_and_cookie(self):
        for secure in ('0', '1'):
            with self.subTest(secure=secure):
                headers = self.callback_headers(secure)
                self.assertEqual(headers['Location'], '/lms/')
                self.assertEqual(headers['Cache-Control'], 'no-store')
                self.assertEqual(headers['Referrer-Policy'], 'same-origin')
                cookie = SimpleCookie(headers['Set-Cookie'])['shimentox_session']
                self.assertEqual(cookie['path'], '/lms')
                self.assertEqual(cookie['max-age'], '28800')
                self.assertTrue(cookie['httponly'])
                self.assertEqual(cookie['samesite'], 'Lax')
                self.assertEqual(bool(cookie['secure']), secure == '1')

    def test_f02_t05_failure_redirect_has_fixed_error_and_no_session_cookie(self):
        headers = self.callback_headers('1', failure=True)
        self.assertEqual(headers['Location'], '/lms/?signin_error=timesheet-expired')
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertEqual(headers['Referrer-Policy'], 'same-origin')
        self.assertNotIn('Set-Cookie', headers)


if __name__ == '__main__':
    unittest.main()

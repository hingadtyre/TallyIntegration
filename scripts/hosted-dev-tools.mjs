import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { join } from 'node:path';
import process from 'node:process';

export function generateCertificate(key, cert) {
  const openssl =
    process.env.OPENSSL ??
    join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/usr/bin/openssl.exe');
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-noenc',
      '-days',
      '30',
      '-subj',
      '/CN=Stockbridge local development',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
}

export function certificatePin(file) {
  const cert = new X509Certificate(readFileSync(file));
  return createHash('sha256')
    .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
}

export function createLocalProxy(key, cert, backendPort, challengePoll = () => false) {
  return createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.url === '/connector/poll' && challengePoll()) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Temporary proxy challenge' }));
      return;
    }
    const forward = request(
      {
        hostname: '127.0.0.1',
        port: backendPort(),
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    forward.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502);
      res.end('The local Stockbridge backend is offline.');
    });
    req.on('error', () => forward.destroy());
    req.pipe(forward);
  });
}

export function createTallyFixture(companyOpen = () => true) {
  const rows = {
    Company: '<COMPANY><NAME>Pilot fixture</NAME><GUID>fixture</GUID></COMPANY>',
    StockItem:
      '<STOCKITEM NAME="Test tyre"><GUID>item</GUID><BASEUNITS>nos</BASEUNITS><CLOSINGBALANCE>12 nos</CLOSINGBALANCE><STOCKBRIDGECOMPANYGUID>fixture</STOCKBRIDGECOMPANYGUID></STOCKITEM>',
    Ledger:
      '<LEDGER NAME="Test seller"><GUID>seller</GUID><STOCKBRIDGECOMPANYGUID>fixture</STOCKBRIDGECOMPANYGUID></LEDGER>',
    'Vouchers : Ledger': '',
  };
  return createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      if (body.length + chunk.length > 128 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      body += chunk;
    }
    const kind = Object.keys(rows).find((name) => body.includes('<TYPE>' + name + '</TYPE>'));
    if (req.method !== 'POST' || !kind || !body.includes('<TALLYREQUEST>Export</TALLYREQUEST>')) {
      res.writeHead(400);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/xml');
    res.end(
      '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' +
        (kind === 'Company' && !companyOpen() ? '' : rows[kind]) +
        '</COLLECTION></DATA></BODY></ENVELOPE>',
    );
  });
}

'use strict';

const fs = require('fs');
const path = require('path');
const selfsigned = require('selfsigned');

const CERT_DIR = path.join(__dirname, '..', 'certs');

/**
 * Returns a locally-trusted-by-you development certificate for HTTPS so that
 * phones on the same Wi-Fi can open the camera (browsers require a secure
 * context for getUserMedia outside localhost). Phones show a one-time
 * "not private connection" warning; accept it to continue.
 */
async function ensureDevCertificate(lanIp) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const certPath = path.join(CERT_DIR, 'dev-cert.pem');
  const keyPath = path.join(CERT_DIR, 'dev-key.pem');
  const metaPath = path.join(CERT_DIR, 'dev-meta.json');

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const cert = fs.readFileSync(certPath, 'utf8');
    const key = fs.readFileSync(keyPath, 'utf8');
    const fresh = Date.now() - meta.createdAt < 300 * 24 * 60 * 60 * 1000;
    if (fresh && meta.lanIp === (lanIp || null) && cert && key) {
      return { cert, key, created: false };
    }
  } catch (_) {
    /* generate a fresh pair below */
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    { type: 7, ip: '::1' },
  ];
  if (lanIp) altNames.push({ type: 7, ip: lanIp });

  const notBeforeDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfterDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'REALITY STRIKE LAN' }],
    {
      keyType: 'rsa',
      keySize: 2048,
      algorithm: 'sha256',
      notBeforeDate,
      notAfterDate,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    }
  );
  fs.writeFileSync(certPath, pems.cert, 'utf8');
  fs.writeFileSync(keyPath, pems.private, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify({ lanIp: lanIp || null, createdAt: Date.now() }, null, 2));
  return { cert: pems.cert, key: pems.private, created: true };
}

module.exports = { ensureDevCertificate };

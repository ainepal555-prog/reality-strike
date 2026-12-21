'use strict';

const http = require('http');
const https = require('https');
const { createRealtime, pickLanIp } = require('./app');
const { ensureDevCertificate } = require('./cert');

async function main() {
  const port = Number(process.env.PORT || 3000);
  const httpsPort = Number(process.env.HTTPS_PORT || 3443);
  const httpsEnabled = process.env.HTTPS !== '0';
  const lanIp = process.env.LAN_IP || pickLanIp();

  const realtime = createRealtime({
    fallbackJoinBase: `http://localhost:${port}`,
    lanIp,
    httpsPort: httpsEnabled && httpsPort ? httpsPort : null,
    verbose: process.env.VERBOSE === '1',
  });

  const httpServer = http.createServer(realtime.app);
  realtime.attach(httpServer);

  let httpsServer = null;
  let certNote = '';
  if (httpsEnabled && httpsPort) {
    try {
      const { cert, key, created } = await ensureDevCertificate(lanIp);
      httpsServer = https.createServer({ cert, key }, realtime.app);
      realtime.attach(httpsServer);
      certNote = created ? ' (new dev certificate generated)' : '';
    } catch (err) {
      console.warn(`[https] Could not start HTTPS listener: ${err.message}`);
      httpsServer = null;
    }
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log('');
    console.log('  ██████╗ ███████╗ █████╗ ██╗     ██╗████████╗██╗   ██╗');
    console.log('  ██╔══██╗██╔════╝██╔══██╗██║     ██║╚══██╔══╝╚██╗ ██╔╝');
    console.log('  ██████╔╝█████╗  ███████║██║     ██║   ██║    ╚████╔╝ ');
    console.log('  ██╔══██╗██╔══╝  ██╔══██║██║     ██║   ██║     ╚██╔╝  ');
    console.log('  ██║  ██║███████╗██║  ██║███████╗██║   ██║      ██║   ');
    console.log('  ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝╚═╝   ╚═╝      ╚═╝   ');
    console.log('  S T R I K E   —   camera-AR multiplayer');
    console.log('');
    console.log(`  Desktop / this device : http://localhost:${port}`);
    if (httpsServer) {
      console.log(`  Phones on same Wi-Fi  : https://${lanIp || '<your-lan-ip>'}:${httpsPort}${certNote}`);
      console.log('  (Accept the one-time self-signed certificate warning on each phone.)');
    }
    console.log('');
    if (httpsServer) {
      httpsServer.listen(httpsPort, '0.0.0.0', () => {
        console.log(`[https] listening on :${httpsPort}`);
      });
      httpsServer.on('error', (err) => {
        console.warn(`[https] Listener error: ${err.message}`);
      });
    }
  });

  function shutdown() {
    httpServer.close();
    if (httpsServer) httpsServer.close();
    if (realtime.io) realtime.io.close();
    if (realtime.game) realtime.game.dispose();
  }
  process.on('SIGINT', () => {
    shutdown();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    shutdown();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

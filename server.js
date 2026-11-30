'use strict';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`\nSmartShop needs Node.js 22.13 or newer. You have ${process.versions.node}.`);
  console.error('Termux: pkg upgrade nodejs    Other systems: https://nodejs.org\n');
  process.exit(1);
}

const os = require('os');
const { createApp } = require('./src/app');

const app = createApp();
const { port, host, dbPath } = app.config;

app.server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${port} is already in use. Stop the other program, or start SmartShop on another port:`);
    console.error(`  PORT=${port + 1} npm start\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

app.server.listen(port, host, () => {
  console.log('\nSmartShop is running.');
  console.log(`  Open the website:  http://localhost:${port}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) console.log(`  On your Wi-Fi:     http://${i.address}:${port}`);
    }
  }
  console.log(`  Database file:     ${dbPath}`);
  console.log('  Press Ctrl+C to stop.\n');
});

const stop = () => { console.log('\nStopping SmartShop...'); app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// "The server must be designed to run continuously within a VPS
// environment." The app code itself already binds 0.0.0.0 and exposes
// GET /api/health (config.js, server.js) -- this file is the other half,
// restart-on-crash and start-on-boot, via PM2:
//
//   npm install -g pm2
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup   # re-run the printed command once, as root
//
// PM2 restarts the process on crash and on reboot (after `pm2 startup` +
// `pm2 save`); it does not replace a reverse proxy (nginx/Caddy) for TLS --
// terminate wss:// and https:// there, proxying to this process's plain
// http/ws on 127.0.0.1 or the VPS's private interface.
module.exports = {
  apps: [
    {
      name: 'bidbot-backend',
      cwd: __dirname,
      script: 'src/server.js',
      node_args: '--env-file-if-exists=.env',
      instances: 1, // the in-memory Store (store.js) is not safe to run twice against one STORE_DIR
      autorestart: true,
      max_restarts: 50,
      restart_delay: 2000,
      env: { NODE_ENV: 'production' },
    },
  ],
};

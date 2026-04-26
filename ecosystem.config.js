// PM2 ecosystem file — manages the supaping process
// Usage:
//   pm2 start ecosystem.config.js   (start / restart)
//   pm2 stop supaping               (stop)
//   pm2 logs supaping               (tail logs)
//   pm2 monit                       (live monitor)
//   pm2 save                        (persist across reboots)
//   pm2 startup                     (generate OS boot script)

module.exports = {
  apps: [
    {
      name: 'supaping',
      script: 'index.js',

      // Keep the process alive forever; restart if it crashes
      autorestart: true,
      watch: false,

      // Memory ceiling — restart if process exceeds 200 MB
      max_memory_restart: '200M',

      // Load .env automatically so PM2 does not need shell env vars
      env_file: '.env',

      // Merge process.env from the shell into PM2's env (belt-and-suspenders)
      env: {
        NODE_ENV: 'production',
      },

      // Logging
      out_file: './logs/supaping-out.log',
      error_file: './logs/supaping-error.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',

      // Give the process 5 s to start before PM2 considers it alive
      min_uptime: '5s',

      // Number of consecutive restart attempts before PM2 stops trying
      max_restarts: 10,

      // Exponential backoff between restarts (ms)
      restart_delay: 4000,
    },
  ],
};

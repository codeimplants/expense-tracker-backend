// PM2 on the server. dev and prod each run from their own checkout with their own .env, so a build of one never touches the other.
// scripts/deploy.sh sets APP_ENV and PM2_NAME. The API runs on the Node that runs this command, which can be newer than the one PM2 itself runs on.
// INSTANCES above 1 needs cluster mode, where PM2's own Node is used: that must then be 22.13 or later too. Limits, live updates and background jobs all work across processes.
const appEnv = process.env.APP_ENV || 'prod';
const instances = Number(process.env.INSTANCES || 1);
module.exports = {
  apps: [{
    name: process.env.PM2_NAME || `expense-api-${appEnv}`, script: 'dist/server.js', cwd: __dirname, node_args: '--enable-source-maps',
    ...(instances > 1 ? { exec_mode: 'cluster', instances } : { exec_mode: 'fork', interpreter: process.execPath }), wait_ready: true, listen_timeout: 15000, kill_timeout: 12000,
    max_memory_restart: '400M', env: { NODE_ENV: 'production', APP_ENV: appEnv },
  }],
};

import { defineConfig, loadEnv } from 'vite';
import { attachSignaling } from './worker/signaling-server.js';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'KNOT_');
  const configureSignaling = ({ httpServer }) => {
    if (httpServer) {
      attachSignaling(httpServer, {
        turnUrls: env.KNOT_TURN_URLS,
        turnSecret: env.KNOT_TURN_SECRET,
      });
    }
  };
  return {
    plugins: [{
      name: 'knot-signaling',
      configureServer: configureSignaling,
      configurePreviewServer: configureSignaling,
    }],
    server: {
      port: 5173,
      host: true,
    },
    build: {
      outDir: 'dist',
      target: 'es2022',
    },
  };
});

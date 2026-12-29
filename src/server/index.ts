import { createCodeAgentApp } from './app.js';

const port = Number(process.env.PORT || 3456);
const host = process.env.HOST || '127.0.0.1';

const { app, missionStore } = createCodeAgentApp();

await missionStore.init();

app.listen(port, host, () => {
  console.log(`[CodeAgent] Commander Server listening at http://${host}:${port}`);
});

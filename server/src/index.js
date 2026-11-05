import { createApp } from './server.js';

const port = Number(process.env.PORT) || 3000;
const questionMs = Number(process.env.QUESTION_MS) || 20000;

createApp({ questionMs }).httpServer.listen(port, () => {
  console.log(`QuizArena is running at http://localhost:${port}`);
});

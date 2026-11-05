// Saved question bank. Stage 1 needs no AI service: games run entirely from this file.
export const QUIZZES = [
  {
    id: 'web-security',
    title: 'Web security basics',
    questions: [
      {
        text: 'Which attack changes a database query by sending crafted input?',
        choices: ['SQL injection', 'Phishing', 'DNS caching', 'Port forwarding'],
        correctIndex: 0,
      },
      {
        text: 'Why should passwords be stored as salted hashes?',
        choices: [
          'They load faster',
          'A stolen database does not directly reveal them',
          'They use less disk space',
          'Users can recover them more easily',
        ],
        correctIndex: 1,
      },
      {
        text: 'A user changes an ID in the URL and sees another user’s data. What is this flaw called?',
        choices: ['Cross-site scripting', 'Buffer overflow', 'Broken access control', 'Denial of service'],
        correctIndex: 2,
      },
      {
        text: 'What does HTTPS add to HTTP?',
        choices: ['Faster page rendering', 'Automatic backups', 'Larger file uploads', 'Encryption in transit'],
        correctIndex: 3,
      },
      {
        text: 'Which control best slows down repeated password guessing?',
        choices: ['Rate limiting logins', 'Minifying JavaScript', 'Adding a CDN', 'Compressing responses'],
        correctIndex: 0,
      },
    ],
  },
  {
    id: 'how-the-internet-works',
    title: 'How the internet works',
    questions: [
      {
        text: 'What does DNS do?',
        choices: [
          'Encrypts web traffic',
          'Translates domain names into IP addresses',
          'Stores website images',
          'Assigns user passwords',
        ],
        correctIndex: 1,
      },
      {
        text: 'Which protocol resends data that gets lost on the way?',
        choices: ['UDP', 'ARP', 'TCP', 'ICMP'],
        correctIndex: 2,
      },
      {
        text: 'What does an HTTP 404 status mean?',
        choices: ['Server crashed', 'Login required', 'Request succeeded', 'Resource not found'],
        correctIndex: 3,
      },
      {
        text: 'What does a load balancer do?',
        choices: [
          'Spreads requests across several servers',
          'Compresses a database',
          'Issues security certificates',
          'Translates domain names',
        ],
        correctIndex: 0,
      },
      {
        text: 'What advantage does a WebSocket have over repeated HTTP requests?',
        choices: [
          'It works without a network',
          'The server can push data over one open connection',
          'It encrypts data by itself',
          'It never disconnects',
        ],
        correctIndex: 1,
      },
    ],
  },
];

export function findQuiz(id) {
  return QUIZZES.find((quiz) => quiz.id === id);
}

export function listQuizzes() {
  return QUIZZES.map(({ id, title, questions }) => ({ id, title, questionCount: questions.length }));
}

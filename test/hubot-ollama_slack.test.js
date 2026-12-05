const nock = require('nock').default;

const Helper = require('./helpers/hubot-helper');
const { createMockTextMessage } = require('./helpers/mock-message');

const helper = new Helper([
  './adapters/slack.js',
  './../src/hubot-ollama.js'
]);

describe('hubot-ollama slack', () => {
  let room = null;
  const OLLAMA_HOST = 'http://127.0.0.1:11434';

  beforeEach(async () => {
    process.env.HUBOT_OLLAMA_MODEL = 'llama3.2';
    room = await helper.createRoom();

    // Mock robot.logger methods
    ['debug', 'info', 'warning', 'error'].forEach((method) => {
      room.robot.logger[method] = vi.fn();
    });

    // Clean all HTTP mocks
    nock.cleanAll();
  });

  afterEach(() => {
    room.destroy();
    nock.cleanAll();
    delete process.env.HUBOT_OLLAMA_MODEL;
    delete process.env.HUBOT_OLLAMA_SYSTEM_PROMPT;
    delete process.env.HUBOT_OLLAMA_CONTEXT_SCOPE;
    delete process.env.HUBOT_OLLAMA_CONTEXT_TURNS;
    delete process.env.HUBOT_OLLAMA_HOST;
    delete process.env.HUBOT_OLLAMA_API_KEY;
    delete process.env.HUBOT_OLLAMA_TOOLS_ENABLED;
    delete process.env.HUBOT_OLLAMA_RESPOND_TO_ADDRESSED_FALLBACK;
  });  // Helper to create a mock Ollama API response
  const mockOllamaChat = (response, options = {}) => {
    const scope = nock(OLLAMA_HOST)
      .post('/api/chat', (body) => {
        // Validate request structure
        expect(body.model).toBeDefined();
        expect(body.messages).toBeInstanceOf(Array);
        return true;
      });

    if (options.timeout) {
      scope.delay(options.timeout);
    }

    if (options.error) {
      scope.replyWithError(options.error);
    } else if (options.statusCode) {
      scope.reply(options.statusCode, options.body || { error: 'API Error' });
    } else {
      scope.reply(200, {
        message: {
          role: 'assistant',
          content: response
        },
        done: true
      });
    }

    return scope;
  };

  describe('Slack Formatting Handling', () => {
    describe('ask hubot a question', () => {
      beforeEach(async () => {
        mockOllamaChat('The capital of France is **Paris**.');

        await room.user.say('alice', 'hubot ask what is the capital of France?');
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      it('hubot responds with ollama output', () => {
        expect(room.messages).toEqual([
          ['alice', 'hubot ask what is the capital of France?'],
          ['hubot', {
            text: 'The capital of France is *Paris*.',
            mrkdwn: true,
          }],
        ]);
      });

      it('calls ollama API with correct model', () => {
        expect(nock.isDone()).toBe(true);
      });

      it('logs debug message', () => {
        expect(room.robot.logger.debug).toHaveBeenCalledWith('Calling Ollama API with model: llama3.2');
      });
    });

    describe('response containing a markdown table', () => {
      beforeEach(async () => {
        mockOllamaChat('Scores:\n\n| Name | Score |\n|---|---|\n| Ann | 10 |');

        await room.user.say('alice', 'hubot ask show the scores');
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      it('sends a table block with text fallback', () => {
        const [, payload] = room.messages[1];
        expect(payload.text).toContain('```');
        expect(payload.blocks).toEqual([
          { type: 'section', text: { type: 'mrkdwn', text: 'Scores:' } },
          {
            type: 'table',
            rows: [
              [{ type: 'raw_text', text: 'Name' }, { type: 'raw_text', text: 'Score' }],
              [{ type: 'raw_text', text: 'Ann' }, { type: 'raw_text', text: '10' }],
            ],
          },
        ]);
      });
    });
  });

  describe('image attachments', () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageMessage = () => createMockTextMessage('hubot ask what is in this picture?', {
      rawMessage: {
        ts: '1716400000.000500',
        files: [
          { name: 'shot.png', mimetype: 'image/png', size: PNG.length, url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/shot.png' },
          { name: 'notes.txt', mimetype: 'text/plain', size: 10, url_private_download: 'https://files.slack.com/files-pri/T1-F2/download/notes.txt' }
        ]
      }
    });
    const mockShow = (model) => nock(OLLAMA_HOST).post('/api/show', { model }).reply(200, { capabilities: ['completion'] });
    let chatBody;
    const mockChat = () => nock(OLLAMA_HOST).post('/api/chat', (body) => { chatBody = body; return true; })
      .reply(200, { message: { role: 'assistant', content: 'A cat.' }, done: true });

    beforeEach(async () => {
      chatBody = null;
      process.env.HUBOT_OLLAMA_VISION_MODEL = 'qwen3-vl';
      room.destroy();
      room = await helper.createRoom();
      room.robot.adapter.client = { web: { token: 'xoxb-test' } };
    });

    afterEach(() => {
      delete process.env.HUBOT_OLLAMA_VISION_MODEL;
    });

    it('downloads images with the bot token and sends them to the vision model', async () => {
      mockShow('qwen3-vl');
      const download = nock('https://files.slack.com', { reqheaders: { authorization: 'Bearer xoxb-test' } })
        .get('/files-pri/T1-F1/download/shot.png')
        .reply(200, PNG, { 'Content-Type': 'image/png' });
      mockChat();

      await room.user.say('alice', imageMessage());
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(download.isDone()).toBe(true);
      const userMessage = chatBody.messages[chatBody.messages.length - 1];
      expect(userMessage.images).toEqual([PNG.toString('base64')]);
      expect(chatBody.model).toBe('qwen3-vl');
      expect(room.messages[1][1].text).toBe('A cat.');
    });

    it('uses the default model for prompts without images', async () => {
      mockShow('llama3.2');
      mockChat();

      await room.user.say('alice', 'hubot ask what is the capital of France?');
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(chatBody.model).toBe('llama3.2');
    });

    it('falls back to the default model when no image could be downloaded', async () => {
      mockShow('llama3.2');
      nock('https://files.slack.com')
        .get('/files-pri/T1-F1/download/shot.png')
        .reply(200, '<html>login</html>', { 'Content-Type': 'text/html' });
      mockChat();

      await room.user.say('alice', imageMessage());
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(room.messages[1][1].text).toMatch(/could not be read/);
      expect(chatBody.messages[chatBody.messages.length - 1].images).toBeUndefined();
      expect(chatBody.model).toBe('llama3.2');
      expect(room.messages[2][1].text).toBe('A cat.');
    });

    it('recovers files the adapter drops from file_share messages via the socket event', async () => {
      mockShow('qwen3-vl');
      nock('https://files.slack.com')
        .get('/files-pri/T1-F1/download/shot.png')
        .reply(200, PNG, { 'Content-Type': 'image/png' });
      mockChat();

      const raw = imageMessage().rawMessage;
      room.robot.adapter.socket.emit('message', {
        event: { ...raw, subtype: 'file_share', channel: 'room1', event_ts: raw.ts, thread_ts: '1716399999.000100' }
      });
      const topicMessage = createMockTextMessage('hubot ask what is in this picture?');
      topicMessage.id = raw.ts;

      await room.user.say('alice', topicMessage);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(topicMessage.thread_ts).toBe('1716399999.000100');
      expect(chatBody.messages[chatBody.messages.length - 1].images).toEqual([PNG.toString('base64')]);
    });

    it('ignores attachments when no vision model is configured', async () => {
      delete process.env.HUBOT_OLLAMA_VISION_MODEL;
      room.destroy();
      room = await helper.createRoom();
      room.robot.adapter.client = { web: { token: 'xoxb-test' } };
      mockChat();

      await room.user.say('alice', imageMessage());
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(chatBody.model).toBe('llama3.2');
      expect(chatBody.messages[chatBody.messages.length - 1].images).toBeUndefined();
      expect(room.messages[1][1].text).toBe('A cat.');
    });
  });

  describe('usage command', () => {
    it('sends cloud usage as a table block', async () => {
      process.env.HUBOT_OLLAMA_API_KEY = 'test-key';
      process.env.HUBOT_OLLAMA_HOST = 'https://ollama.com';
      room.destroy();
      room = await helper.createRoom();
      nock('https://ollama.com').get('/api/balance').reply(200, { purchased: { balance_usd: 4.99 } });
      nock('https://ollama.com').get('/api/usage').query({ range: '7d' }).reply(200, { range: '7d', totals: { request_count: 3 } });

      await room.user.say('alice', 'hubot ollama usage');
      await new Promise((resolve) => setTimeout(resolve, 150));

      const [, payload] = room.messages[1];
      expect(payload.blocks).toEqual([{
        type: 'table',
        rows: [
          [{ type: 'raw_text', text: 'Metric' }, { type: 'raw_text', text: 'Value' }],
          [{ type: 'raw_text', text: 'Purchased credit' }, { type: 'raw_text', text: '$4.99' }],
          [{ type: 'raw_text', text: 'Requests (7d)' }, { type: 'raw_text', text: '3' }],
        ],
      }]);
    });
  });

  describe('Slack Reaction Lifecycle', () => {
    it('adds and removes thought balloon reaction around prompt handling', async () => {
      process.env.HUBOT_OLLAMA_TOOLS_ENABLED = 'false';
      room.destroy();
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });

      const addReaction = vi.fn().mockResolvedValue({ ok: true });
      const removeReaction = vi.fn().mockResolvedValue({ ok: true });
      room.robot.adapter.client = {
        web: {
          reactions: {
            add: addReaction,
            remove: removeReaction
          }
        }
      };

      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Hello from Slack.');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        room: 'room1',
        rawMessage: { ts: '1716400000.000100' }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(addReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });

      expect(removeReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });
    });

    it('derives reaction target from Slack Events-style raw message envelope', async () => {
      process.env.HUBOT_OLLAMA_TOOLS_ENABLED = 'false';
      room.destroy();
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });

      const addReaction = vi.fn().mockResolvedValue({ ok: true });
      const removeReaction = vi.fn().mockResolvedValue({ ok: true });
      room.robot.adapter.client = {
        web: {
          reactions: {
            add: addReaction,
            remove: removeReaction
          }
        }
      };

      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Hello from Slack envelope payload.');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        room: null,
        rawMessage: {
          event: {
            channel: 'D05PXMQH295',
            ts: '1778993655.375269'
          }
        }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(addReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'D05PXMQH295',
        timestamp: '1778993655.375269'
      });

      expect(removeReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'D05PXMQH295',
        timestamp: '1778993655.375269'
      });
    });

  });

  describe('Slack Thinking Status Lifecycle', () => {
    it('sets and clears thinking status instead of adding a reaction, when supported', async () => {
      process.env.HUBOT_OLLAMA_TOOLS_ENABLED = 'false';
      room.destroy();
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });

      const addReaction = vi.fn().mockResolvedValue({ ok: true });
      const removeReaction = vi.fn().mockResolvedValue({ ok: true });
      const setStatus = vi.fn().mockResolvedValue({ ok: true });
      room.robot.adapter.client = {
        web: {
          reactions: {
            add: addReaction,
            remove: removeReaction
          },
          assistant: {
            threads: {
              setStatus
            }
          }
        }
      };

      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Hello from Slack.');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        room: 'room1',
        rawMessage: { ts: '1716400000.000100' }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(setStatus).toHaveBeenCalledWith({
        channel_id: 'room1',
        thread_ts: '1716400000.000100',
        status: 'is thinking...'
      });
      expect(setStatus).toHaveBeenCalledWith({
        channel_id: 'room1',
        thread_ts: '1716400000.000100',
        status: ''
      });
      expect(addReaction).not.toHaveBeenCalled();
      expect(removeReaction).not.toHaveBeenCalled();
    });

    it('falls back to the emoji reaction when setStatus is not supported by the adapter', async () => {
      process.env.HUBOT_OLLAMA_TOOLS_ENABLED = 'false';
      room.destroy();
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });

      const addReaction = vi.fn().mockResolvedValue({ ok: true });
      const removeReaction = vi.fn().mockResolvedValue({ ok: true });
      room.robot.adapter.client = {
        web: {
          reactions: {
            add: addReaction,
            remove: removeReaction
          }
        }
      };

      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Hello from Slack.');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        room: 'room1',
        rawMessage: { ts: '1716400000.000100' }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(addReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });
      expect(removeReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });
    });

    it('falls back to the emoji reaction when setStatus rejects (e.g. missing scope)', async () => {
      process.env.HUBOT_OLLAMA_TOOLS_ENABLED = 'false';
      room.destroy();
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });

      const addReaction = vi.fn().mockResolvedValue({ ok: true });
      const removeReaction = vi.fn().mockResolvedValue({ ok: true });
      const setStatus = vi.fn().mockRejectedValue(new Error('missing_scope'));
      room.robot.adapter.client = {
        web: {
          reactions: {
            add: addReaction,
            remove: removeReaction
          },
          assistant: {
            threads: {
              setStatus
            }
          }
        }
      };

      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Hello from Slack.');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        room: 'room1',
        rawMessage: { ts: '1716400000.000100' }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(setStatus).toHaveBeenCalled();
      expect(addReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });
      expect(removeReaction).toHaveBeenCalledWith({
        name: 'thought_balloon',
        channel: 'room1',
        timestamp: '1716400000.000100'
      });
      expect(room.messages).toEqual([
        ['alice', 'hubot ask hello'],
        ['hubot', {
          text: 'Hello from Slack.',
          mrkdwn: true,
        }],
      ]);
    });
  });

  describe('Thread scope (HUBOT_OLLAMA_CONTEXT_SCOPE=thread)', () => {
    beforeEach(async () => {
      room.destroy();
      process.env.HUBOT_OLLAMA_CONTEXT_SCOPE = 'thread';
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });
    });

    afterEach(() => {
      delete process.env.HUBOT_OLLAMA_CONTEXT_SCOPE;
    });

    it('should start a new thread when the triggering message is not already in one', async () => {
      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Thread reply');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        rawMessage: {
          ts: '1700000000.000001'
        }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      const lastMessage = room.messages[room.messages.length - 1];
      expect(lastMessage[1]).toMatchObject({
        text: 'Thread reply',
        mrkdwn: true,
        thread_ts: '1700000000.000001',
      });
    });

    it('should reply in the existing thread when the triggering message is already in one', async () => {
      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Thread reply');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        rawMessage: {
          ts: '1700000000.000002',
          thread_ts: '1700000000.000001',
        }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      const lastMessage = room.messages[room.messages.length - 1];
      expect(lastMessage[1]).toMatchObject({
        text: 'Thread reply',
        mrkdwn: true,
        thread_ts: '1700000000.000001',
      });
    });
  });

  describe('Non-thread scopes (HUBOT_OLLAMA_CONTEXT_SCOPE=room)', () => {
    beforeEach(async () => {
      room.destroy();
      process.env.HUBOT_OLLAMA_CONTEXT_SCOPE = 'room';
      room = await helper.createRoom();
      ['debug', 'info', 'warning', 'error'].forEach((method) => {
        room.robot.logger[method] = vi.fn();
      });
    });

    afterEach(() => {
      delete process.env.HUBOT_OLLAMA_CONTEXT_SCOPE;
    });

    it('should not add thread_ts when triggering message is not in a thread', async () => {
      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Room reply');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        rawMessage: {
          ts: '1700000000.000003'
        }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      const lastMessage = room.messages[room.messages.length - 1];
      expect(lastMessage[1]).toMatchObject({ text: 'Room reply', mrkdwn: true });
      expect(lastMessage[1]).not.toHaveProperty('thread_ts');
    });

    it('should reply in the thread when triggering message is already in one', async () => {
      nock(OLLAMA_HOST)
        .post('/api/show', { name: 'llama3.2' })
        .reply(200, { capabilities: [] });

      mockOllamaChat('Room thread reply');

      await room.user.say('alice', createMockTextMessage('hubot ask hello', {
        rawMessage: {
          ts: '1700000000.000004',
          thread_ts: '1700000000.000003',
        }
      }));
      await new Promise((resolve) => setTimeout(resolve, 150));

      const lastMessage = room.messages[room.messages.length - 1];
      expect(lastMessage[1]).toMatchObject({
        text: 'Room thread reply',
        mrkdwn: true,
        thread_ts: '1700000000.000003',
      });
    });
  });
});

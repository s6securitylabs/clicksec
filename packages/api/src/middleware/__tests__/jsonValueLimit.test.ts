import express from 'express';
import request from 'supertest';

import { countJsonValues, limitJsonValues } from '@/middleware/jsonValueLimit';

const mockLogger = { warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  get default() {
    return mockLogger;
  },
}));

import { appErrorHandler } from '@/middleware/error';

const count = (text: string, max = 1000) =>
  countJsonValues(Buffer.from(text), max);

describe('countJsonValues', () => {
  it('counts elements, members and nested containers', () => {
    expect(count('[1,2,3]')).toBe(3);
    expect(count('{"a":1,"b":[{},{}]}')).toBe(6);
    expect(count('"text"')).toBe(0);
  });

  it('ignores commas and brackets inside strings, including after escapes', () => {
    expect(count('{"a":"x,[{"}')).toBe(1);
    expect(count('["a\\",[,",1]')).toBe(2);
    expect(count('["a\\\\",1]')).toBe(2);
  });

  it('counts deep nesting and stops soon after the limit', () => {
    expect(count('['.repeat(5000), 10)).toBe(11);
  });

  it('survives a string that never ends', () => {
    expect(count('["abc\\')).toBe(1);
  });
});

describe('limitJsonValues', () => {
  const app = express();
  app.use(express.json({ limit: '32mb', verify: limitJsonValues(10) }));
  app.post('/', (req, res) => res.json(req.body));
  app.use(appErrorHandler);

  beforeEach(() => jest.clearAllMocks());

  it('passes a request at the limit on unchanged', async () => {
    const body = [1, 2, 3, 4, 5, 6, 7, 8, 9, 'a,b,c,d'];
    const res = await request(app).post('/').send(body).expect(200);
    expect(res.body).toEqual(body);
  });

  it('refuses one over the limit and keeps the body out of the log', async () => {
    const res = await request(app)
      .post('/')
      .send([...Array(10).fill(0), 'private'])
      .expect(413);
    expect(res.body).toEqual({ message: 'Request has too many values' });
    expect(mockLogger.error).not.toHaveBeenCalled();
    const [{ err }] = mockLogger.warn.mock.calls[0];
    expect(err).not.toHaveProperty('body');
  });

  it('does not let another encoding hide the values', async () => {
    await request(app)
      .post('/')
      .set('Content-Type', 'application/json; charset=utf-16le')
      .send(Buffer.from('["\u2200",1,2,3]', 'utf16le').toString('latin1'))
      .expect(413);
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { attachmentContentId, openAttachment } from './attachmentOpen';

const ORIGIN = 'unbiase-app://app';
const ID = '5fb6ab7b-a7b7-4900-9a0e-4a4af154b44d';

describe('opening an attachment the page asks for (UA-622)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-open-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('takes only our origin\'s content route with a well-formed id', () => {
    expect(attachmentContentId(`${ORIGIN}/api/v1/attachments/${ID}/content`, ORIGIN)).toBe(ID);
    expect(attachmentContentId(`${ORIGIN}/api/v1/attachments/${ID}/content?x=1`, ORIGIN)).toBeNull();
    expect(attachmentContentId(`${ORIGIN}/api/v1/attachments/../../x/content`, ORIGIN)).toBeNull();
    expect(attachmentContentId(`https://evil.example/api/v1/attachments/${ID}/content`, ORIGIN)).toBeNull();
    expect(attachmentContentId(`${ORIGIN}/api/v1/attachments/url?attachmentId=${ID}`, ORIGIN)).toBeNull();
    expect(attachmentContentId('not a url', ORIGIN)).toBeNull();
  });

  it('reads it through the facade, writes it to the app\'s folder privately and hands it to the Mac, never when hidden', async () => {
    const opened: string[] = [];
    const logged: string[] = [];
    const pdf = Buffer.from('%PDF-1.4 tiny');
    const api = async (request: Request) => {
      expect(request.url).toBe(`${ORIGIN}/api/v1/attachments/${ID}/content`);
      return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
    };
    const opener = { api, dir: path.join(dir, 'opened'), open: async (file: string) => { opened.push(file); return ''; }, hidden: false, log: (event: string) => logged.push(event) };
    const file = await openAttachment(`${ORIGIN}/api/v1/attachments/${ID}/content`, ID, opener);
    expect(file).toBe(path.join(dir, 'opened', `${ID}.pdf`));
    expect(fs.readFileSync(file!)).toEqual(pdf);
    expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, 'opened')).mode & 0o777).toBe(0o700);
    expect(opened).toEqual([file]);
    expect(await openAttachment(`${ORIGIN}/api/v1/attachments/${ID}/content`, ID, { ...opener, hidden: true })).toBe(file);
    expect(opened).toHaveLength(1);
    const missing = await openAttachment(`${ORIGIN}/api/v1/attachments/${ID}/content`, ID, { ...opener, api: async () => new Response('{"code":"ATTACHMENT_NOT_FOUND"}', { status: 404 }) });
    expect(missing).toBeNull();
    expect(logged).toEqual(['attachment opened', 'attachment opened', 'attachment not opened']);
  });
});

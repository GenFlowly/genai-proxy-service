-- The search index of engine 0.1.2 over search_fixture.py's account, written by its own code with stand-in vectors.
CREATE TABLE search_docs (
    account_id TEXT NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    hash       TEXT NOT NULL,
    chunks     INTEGER NOT NULL,
    scope      TEXT,
    parent     TEXT,
    meta       TEXT NOT NULL CHECK (json_valid(meta)),
    created_at TEXT,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, doc_id)
);
CREATE INDEX search_docs_by_kind ON search_docs (account_id, kind);
CREATE TABLE search_chunks (
    rid        INTEGER PRIMARY KEY,
    account_id TEXT NOT NULL,
    id         TEXT NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    chunk      INTEGER NOT NULL,
    scope      TEXT,
    parent     TEXT,
    text       TEXT NOT NULL,
    idents     TEXT NOT NULL,
    created_at TEXT,
    embedded   TEXT,
    UNIQUE (account_id, id)
);
CREATE INDEX search_chunks_by_doc ON search_chunks (account_id, doc_id);
CREATE INDEX search_chunks_by_embedded ON search_chunks (embedded, created_at);
CREATE VIRTUAL TABLE search_fts USING fts5(
    text, content='search_chunks', content_rowid='rid', tokenize="unicode61 tokenchars '_'");
CREATE VIRTUAL TABLE search_trigram USING fts5(
    idents, content='search_chunks', content_rowid='rid', tokenize='trigram');
CREATE TRIGGER search_chunks_ai AFTER INSERT ON search_chunks BEGIN
    INSERT INTO search_fts (rowid, text) VALUES (new.rid, new.text);
    INSERT INTO search_trigram (rowid, idents) VALUES (new.rid, new.idents);
END;
CREATE TRIGGER search_chunks_ad AFTER DELETE ON search_chunks BEGIN
    INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.rid, old.text);
    INSERT INTO search_trigram (search_trigram, rowid, idents) VALUES ('delete', old.rid, old.idents);
END;
CREATE TRIGGER search_chunks_au AFTER UPDATE OF text, idents ON search_chunks BEGIN
    INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.rid, old.text);
    INSERT INTO search_trigram (search_trigram, rowid, idents) VALUES ('delete', old.rid, old.idents);
    INSERT INTO search_fts (rowid, text) VALUES (new.rid, new.text);
    INSERT INTO search_trigram (rowid, idents) VALUES (new.rid, new.idents);
END;
CREATE TABLE vec_81bac0f2a1f1fef0 (
                id         TEXT NOT NULL,
                account_id TEXT NOT NULL,
                item_id    TEXT NOT NULL,
                chunk      INTEGER NOT NULL,
                data_type  TEXT,
                text       TEXT,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                vector     BLOB NOT NULL,
                pushed     INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (account_id, id)
            );
CREATE INDEX vec_81bac0f2a1f1fef0_by_account ON vec_81bac0f2a1f1fef0 (account_id, item_id);
CREATE TABLE vec_c32aa143d3ec4f79 (
                id         TEXT NOT NULL,
                account_id TEXT NOT NULL,
                item_id    TEXT NOT NULL,
                chunk      INTEGER NOT NULL,
                data_type  TEXT,
                text       TEXT,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                vector     BLOB NOT NULL,
                pushed     INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (account_id, id)
            );
CREATE INDEX vec_c32aa143d3ec4f79_by_account ON vec_c32aa143d3ec4f79 (account_id, item_id);
INSERT INTO "search_docs" VALUES('agent-data','turn:claude/s1:1','turn','eaded10c24b9ae1bc9431ad29a9125e5a0aae71dcabc7efc3a424e94fce3a3c9',1,'ws-shop','claude/s1','{"vendor": "claude", "rev": "r-claude/s1-1", "title": null, "sourceId": "claude/s1", "sourceRef": "1"}','2026-12-20T10:00:00Z',1798529755127);
INSERT INTO "search_docs" VALUES('agent-data','turn:claude/s1:2','turn','4867046dd3c0fa9034e76658c449d83431da9f62aa321db6c11f9e103ebe0e60',1,'ws-shop','claude/s1','{"vendor": "claude", "rev": "r-claude/s1-2", "title": null, "sourceId": "claude/s1", "sourceRef": "2"}','2026-12-20T10:00:00Z',1798529755128);
INSERT INTO "search_docs" VALUES('agent-data','turn:codex/s2:1','turn','04fcf6ce3e8ce1acb14f4a8a0652cf09627521cc99eaf90ccb6a2463140db693',1,'ws-blog','codex/s2','{"vendor": "codex", "rev": "r-codex/s2-1", "title": null, "sourceId": "codex/s2", "sourceRef": "1"}','2026-12-20T10:00:00Z',1798529755128);
INSERT INTO "search_docs" VALUES('agent-data','note:shop/memory/payments.md','note','271ce05eb8bcc46cc8046ddb17cd3f04e3f1e30ef1e541f287c81502643aef64',1,'ws-shop',NULL,'{"vendor": "claude", "rev": "r-shop/memory/payments.md", "title": "Payments", "sourceId": "shop/memory/payments.md", "sourceRef": "1"}','2026-12-20T10:00:00Z',1798529755128);
INSERT INTO "search_docs" VALUES('agent-data','note:blog/memory/deploy.md','note','3aff8da4b7411159237027f8cb50d6cb13e9d69d8e66d24a46624409077c3184',1,'ws-blog',NULL,'{"vendor": "claude", "rev": "r-blog/memory/deploy.md", "title": "Deploy", "sourceId": "blog/memory/deploy.md", "sourceRef": "1"}','2026-12-20T10:00:00Z',1798529755129);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-iceland-1','message','547ba0f3f3b18605def5f34aa9ad7e8a642380c4a70af9ff9e617664d2640d85',1,'chat','C-iceland','{"messageId": "Q-iceland-1", "role": "user"}','2026-12-01T02:00:00Z',1798529755129);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-iceland-2','message','28963f89551d4954e45fdc34ea84a34cdbbfb02254edeb1e63ac85f8bebb321b',1,'chat','C-iceland','{"messageId": "Q-iceland-2", "role": "user"}','2026-12-01T04:00:00Z',1798529755129);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-iceland-3','message','a16e3e09bb037e5684cd7d36fab3e1ac7de926adce9c03c472ea73753fdb2819',1,'chat','C-iceland','{"messageId": "Q-iceland-3", "role": "user"}','2026-12-01T06:00:00Z',1798529755130);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-iceland-1','message','c158653753df437763dcc59a81dfb2e55025dcc9c7fb464e6b1251e0ac2bea70',4,'chat','C-iceland','{"messageId": "R-iceland-1", "role": "assistant"}','2026-12-01T03:00:00Z',1798529755131);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-iceland-2','message','2a8d3e0cbee72e6382f7b8645165acac54ccee19d1d9d03f78e412fa68c10f69',1,'chat','C-iceland','{"messageId": "R-iceland-2", "role": "assistant"}','2026-12-01T05:00:00Z',1798529755134);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-iceland-3','message','c4a964dfa5df2f357c8f70d7fad65eb41102b37ea49d68939bcc60089b22f572',1,'chat','C-iceland','{"messageId": "R-iceland-3", "role": "assistant"}','2026-12-01T07:00:00Z',1798529755135);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-garden-1','message','12b56cb5f6d2197f2e993d82e64a6ef3c6e93667f543343933fedfe7b0623c5c',1,'chat','C-garden','{"messageId": "Q-garden-1", "role": "user"}','2026-12-01T09:00:00Z',1798529755136);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-garden-2','message','67080cc44efbddca6ac92b44e9145aea3cad1ea6a5fc7e50a0bfbb10d9b9ccc6',1,'chat','C-garden','{"messageId": "Q-garden-2", "role": "user"}','2026-12-01T11:00:00Z',1798529755137);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-garden-3','message','cb1de04a389942a943ba78b1f20ce300e43d308bff5c40c8d8fb865e43c96353',1,'chat','C-garden','{"messageId": "Q-garden-3", "role": "user"}','2026-12-01T13:00:00Z',1798529755137);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-garden-1','message','8ef956a247797807103543db11553e1a108aabe2482294810531fefccef2603c',1,'chat','C-garden','{"messageId": "R-garden-1", "role": "assistant"}','2026-12-01T10:00:00Z',1798529755138);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-garden-2','message','31c90f1a6d765f7423a2993dcaecc3ae923f042a9a622c3b8ef99e291d3cf000',1,'chat','C-garden','{"messageId": "R-garden-2", "role": "assistant"}','2026-12-01T12:00:00Z',1798529755138);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-garden-3','message','69d4164a529ad3dfb5bf88c309715e45fef96b71b1f679e7c9c078b502663278',1,'chat','C-garden','{"messageId": "R-garden-3", "role": "assistant"}','2026-12-01T14:00:00Z',1798529755138);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-kitchen-1','message','1ba067a64627f1ef94ea05171370313f669d5185d7631e1e3f25f16ad63dce43',1,'chat','C-kitchen','{"messageId": "Q-kitchen-1", "role": "user"}','2026-12-01T16:00:00Z',1798529755139);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-kitchen-2','message','c152129c8f06ba21072b3eb26b7fc2550d6887e53cfab8221fa88cbc5b44f359',1,'chat','C-kitchen','{"messageId": "Q-kitchen-2", "role": "user"}','2026-12-01T18:00:00Z',1798529755139);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-kitchen-1','message','1f2bb2323fd2f03ccf9dcc3c00adaae0b7c559e7af7fd799b9aea4c943a0f5ed',1,'chat','C-kitchen','{"messageId": "R-kitchen-1", "role": "assistant"}','2026-12-01T17:00:00Z',1798529755139);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-kitchen-2','message','203b4dad4800df8eeb5b6c735e670ddafc682d35d3f504ad3d9c8b6208374411',1,'chat','C-kitchen','{"messageId": "R-kitchen-2", "role": "assistant"}','2026-12-01T19:00:00Z',1798529755140);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-work-1','message','980138ea5156b3062630008075466b6485594084c0c49cac35436028e3b93ab4',1,'chat','C-work','{"messageId": "Q-work-1", "role": "user"}','2026-12-01T21:00:00Z',1798529755142);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-work-2','message','a7b70aaf2b811a907433a0aa37b33edb6ed22559372c87fd140647487cfaf341',1,'chat','C-work','{"messageId": "Q-work-2", "role": "user"}','2026-12-01T23:00:00Z',1798529755143);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-work-1','message','cce94ca89c205eeb46b70f1dba72e70da3fee71ccf93763abdbc65c0f84e4471',1,'chat','C-work','{"messageId": "R-work-1", "role": "assistant"}','2026-12-01T22:00:00Z',1798529755144);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-work-2','message','ea8e69e73977f185b318a049aaeaa12e0b338742a7c097a54eb9b57d84a7aa24',1,'chat','C-work','{"messageId": "R-work-2", "role": "assistant"}','2026-12-02T00:00:00Z',1798529755147);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-health-1','message','279449b372cf6520e17a8a9cbfb09ba39c72165aff62b950fecd03296580463b',1,'chat','C-health','{"messageId": "Q-health-1", "role": "user"}','2026-12-02T02:00:00Z',1798529755150);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-health-2','message','34f76329c595dd4436276d5bd8306869b28c0b716fd5c70b729026cd9ae2c6de',1,'chat','C-health','{"messageId": "Q-health-2", "role": "user"}','2026-12-02T04:00:00Z',1798529755151);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-health-1','message','5f76db2ae7cc02cd84ee0c77e2700808c61d539654b184013a1f480069445f41',1,'chat','C-health','{"messageId": "R-health-1", "role": "assistant"}','2026-12-02T03:00:00Z',1798529755152);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-health-2','message','42d11106c6f806f316fdd595304ef108634246c303ba976ebf5c533d2c7f0491',1,'chat','C-health','{"messageId": "R-health-2", "role": "assistant"}','2026-12-02T05:00:00Z',1798529755154);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-german-1','message','0d373326d61f308af37489bf9575a9bfd1d73508372a3c6dde26c53ee41da1ac',1,'chat','C-german','{"messageId": "Q-german-1", "role": "user"}','2026-12-02T07:00:00Z',1798529755156);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-german-1','message','5506b5dce30b6799167ae7e723e475e4376ef738fa2a927189c7b50562ad90eb',1,'chat','C-german','{"messageId": "R-german-1", "role": "assistant"}','2026-12-02T08:00:00Z',1798529755156);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-money-1','message','7a2a7b3433553c37cc04dd13424d68232a1cdf3a4a81bb52bd2fd3f6384ffb68',1,'chat','C-money','{"messageId": "Q-money-1", "role": "user"}','2026-12-02T10:00:00Z',1798529755157);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-money-1','message','57cc61dbec99ad1d5fbbfc61e3e29741b08a07c3fe35144d542ed436629d81ed',1,'chat','C-money','{"messageId": "R-money-1", "role": "assistant"}','2026-12-02T11:00:00Z',1798529755157);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-open-1','message','31a6b7f2c986f80dcc452ffdac151f695e5d1e0f083a5d925285c70882aa777b',1,'chat','C-open','{"messageId": "Q-open-1", "role": "user"}','2026-12-02T13:00:00Z',1798529755158);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-parser-1','message','575fe89fca5465daa4e441521dafcd80baf2933477ea64e0804fdd694b4b4e24',1,'build','C-parser','{"messageId": "Q-parser-1", "role": "user"}','2026-12-02T15:00:00Z',1798529755158);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-parser-2','message','936f906017bfed9c1064f548116c84a0d4e6126942a339857631b8833c9bee9d',1,'build','C-parser','{"messageId": "Q-parser-2", "role": "user"}','2026-12-02T17:00:00Z',1798529755159);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-parser-3','message','d94fc2c36da1fa8c5a568ed2729731dfbb9d608f204c4dbc294b64bc59a26d74',1,'build','C-parser','{"messageId": "Q-parser-3", "role": "user"}','2026-12-02T19:00:00Z',1798529755160);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-parser-1','message','eea28add682e80bdab7d10b5ac94642fd128c48787356a5631f8976840d370aa',1,'build','C-parser','{"messageId": "R-parser-1", "role": "assistant"}','2026-12-02T16:00:00Z',1798529755161);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-parser-2','message','805c8393ec0c1ccee58bccaed0eb7a91cd8114ead0e38dac2bc6228d3d419a48',1,'build','C-parser','{"messageId": "R-parser-2", "role": "assistant"}','2026-12-02T18:00:00Z',1798529755162);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-parser-3','message','e03a930b7735d9f766728745527db9b4c49b9a09482bf1eb52c20aca429c9eb0',1,'build','C-parser','{"messageId": "R-parser-3", "role": "assistant"}','2026-12-02T20:00:00Z',1798529755163);
INSERT INTO "search_docs" VALUES('cust-fixture','message:Q-database-1','message','6b05f89cb5e1e96efbf4845cd610e3043b08bb39488ea53ca2d874276a17fc28',1,'build','C-database','{"messageId": "Q-database-1", "role": "user"}','2026-12-02T22:00:00Z',1798529755164);
INSERT INTO "search_docs" VALUES('cust-fixture','message:R-database-1','message','a5d953c4d00e29d010dfcc71b505bffb590fe97e511f029cfc814963f71b75a2',1,'build','C-database','{"messageId": "R-database-1", "role": "assistant"}','2026-12-02T23:00:00Z',1798529755165);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#peanuts','memory','7de681f67048cb76d987506209a62472d788e069f387ff358ae714c0851a7b0e',1,NULL,NULL,'{"memoryId": "MEM#peanuts"}','2026-12-03T00:00:00Z',1798529755165);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#window','memory','427fa5a314c0641513fb23bc247c8baaa08ec97e760afc00389e471136230ed2',1,NULL,NULL,'{"memoryId": "MEM#window"}','2026-12-03T01:00:00Z',1798529755166);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#daughter','memory','5f8c127364c805df0585c4c2996b2b4a2120edaf053521f3f8fe1478515d960c',1,NULL,NULL,'{"memoryId": "MEM#daughter"}','2026-12-03T02:00:00Z',1798529755167);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#jazz','memory','3f4734336bd877a6bd3fd188654fd6798df75b0a0109cb85f230d7c7360338ef',1,NULL,NULL,'{"memoryId": "MEM#jazz"}','2026-12-03T03:00:00Z',1798529755167);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#vegetarian','memory','881c8059d5521df66a59ce1a31d64178731504df0843639f1b444bd6d27e9ad9',1,NULL,NULL,'{"memoryId": "MEM#vegetarian"}','2026-12-03T04:00:00Z',1798529755167);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#berlin','memory','cf2e6bc377be63c64934bad1127960b1971c4e7f8ef8b439fbbbe757addd6aba',1,NULL,NULL,'{"memoryId": "MEM#berlin"}','2026-12-03T05:00:00Z',1798529755168);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#python','memory','5e938f57e3b84afc97cc8ce1a2ae99bb98931b8bc39e2beb0bec585cb042f0fb',1,NULL,NULL,'{"memoryId": "MEM#python"}','2026-12-03T06:00:00Z',1798529755169);
INSERT INTO "search_docs" VALUES('cust-fixture','memory:MEM#runner','memory','736ba784c3ecc123607d2491f018d26d85c3e26b06a849b391f234f1e12217d5',1,NULL,NULL,'{"memoryId": "MEM#runner"}','2026-12-03T07:00:00Z',1798529755170);
INSERT INTO "search_docs" VALUES('cust-fixture','instruction:I-haiku','instruction','f244717e623187eae64792c2a39947bdeb98662f937e21991146f5d434bcd128',1,NULL,NULL,'{"id": "I-haiku", "version": 1}','2026-12-03T08:00:00Z',1798529755171);
INSERT INTO "search_docs" VALUES('cust-fixture','instruction:I-review','instruction','ee840c6ed46e21b0770e06ca6c96d3a88138002a221dee6e662f0fc6a4df3b04',1,NULL,NULL,'{"id": "I-review", "version": 1}','2026-12-03T09:00:00Z',1798529755171);
INSERT INTO "search_docs" VALUES('cust-fixture','instruction:I-kitchen','instruction','39613a42f383046691bbf5c567c210b6e04f073b9e8d878c1c831923f922dbd6',1,NULL,NULL,'{"id": "I-kitchen", "version": 1}','2026-12-03T10:00:00Z',1798529755172);
INSERT INTO "search_docs" VALUES('cust-fixture','part:P-tone','part','252c0eed450b07fd09de75d5e2ec432d9b270de9b475b28115c4102e85c59d27',1,NULL,NULL,'{"id": "P-tone", "version": 1}','2026-12-03T11:00:00Z',1798529755172);
INSERT INTO "search_docs" VALUES('cust-fixture','part:P-json','part','073628b6fcf73f97b78969d11f7a4d7e62c002229c6de1c54c178baf0c483198',1,NULL,NULL,'{"id": "P-json", "version": 1}','2026-12-03T12:00:00Z',1798529755173);
INSERT INTO "search_docs" VALUES('cust-other','message:Q-other','message','dc2bc30780260852d6f4acc62a8c4a736db77a52d8d4936b08b3e380c3fe7a72',1,'chat','C-other','{"messageId": "Q-other", "role": "user"}','2026-12-01T00:00:01Z',1798529755175);
INSERT INTO "search_chunks" VALUES(1,'agent-data','turn:claude/s1:1#0','turn:claude/s1:1','turn',0,'ws-shop','claude/s1','Add a coupon field to the checkout form and validate it on the server','','2026-12-20T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(2,'agent-data','turn:claude/s1:2#0','turn:claude/s1:2','turn',0,'ws-shop','claude/s1','The coupon is checked in applyCoupon() in src/checkout/coupon.ts; expired ones answer 410','applyCoupon src/checkout/coupon.ts','2026-12-20T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(3,'agent-data','turn:codex/s2:1#0','turn:codex/s2:1','turn',0,'ws-blog','codex/s2','The RSS feed shows the wrong publish date because the server runs in UTC','','2026-12-20T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(4,'agent-data','note:shop/memory/payments.md#0','note:shop/memory/payments.md','note',0,'ws-shop',NULL,'# Payments

Refunds go through the payment provider''s dashboard, never through our admin page.','','2026-12-20T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(5,'agent-data','note:blog/memory/deploy.md#0','note:blog/memory/deploy.md','note',0,'ws-blog',NULL,'# Deploy

The blog is deployed by pushing the tag; the cache is cleared by hand afterwards.','','2026-12-20T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(6,'cust-fixture','message:Q-iceland-1#0','message:Q-iceland-1','message',0,'chat','C-iceland','Plan a week in Iceland for two people','','2026-12-01T02:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(7,'cust-fixture','message:Q-iceland-2#0','message:Q-iceland-2','message',0,'chat','C-iceland','Do we need a four wheel drive?','','2026-12-01T04:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(8,'cust-fixture','message:Q-iceland-3#0','message:Q-iceland-3','message',0,'chat','C-iceland','thanks','','2026-12-01T06:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(9,'cust-fixture','message:R-iceland-1#0','message:R-iceland-1','message',0,'chat','C-iceland','Here is the whole plan for the week in Iceland, day by day.

Day one: land at Keflavik, collect the rental car and drive to Reykjavik. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier. Take the coast road, it is slower and prettier.','','2026-12-01T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(10,'cust-fixture','message:R-iceland-1#1','message:R-iceland-1','message',1,'chat','C-iceland','Day two: the golden circle with Thingvellir, Geysir and Gullfoss. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses. Start before nine to be ahead of the buses.','','2026-12-01T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(11,'cust-fixture','message:R-iceland-1#2','message:R-iceland-1','message',2,'chat','C-iceland','Day three: the south coast, the black beach at Vik and the plane wreck. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there. Never turn your back to the waves there.','','2026-12-01T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(12,'cust-fixture','message:R-iceland-1#3','message:R-iceland-1','message',3,'chat','C-iceland','Day four: the glacier lagoon, where a zodiac boat goes between the icebergs. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better. Book the morning tour, the light is better.','','2026-12-01T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(13,'cust-fixture','message:R-iceland-2#0','message:R-iceland-2','message',0,'chat','C-iceland','Only for the highland roads. The ring road is paved, a small car is fine in June.','','2026-12-01T05:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(14,'cust-fixture','message:R-iceland-3#0','message:R-iceland-3','message',0,'chat','C-iceland','Enjoy Reykjavik!','','2026-12-01T07:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(15,'cust-fixture','message:Q-garden-1#0','message:Q-garden-1','message',0,'chat','C-garden','When do I plant garlic?','','2026-12-01T09:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(16,'cust-fixture','message:Q-garden-2#0','message:Q-garden-2','message',0,'chat','C-garden','My tomatoes have brown spots on the leaves','','2026-12-01T11:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(17,'cust-fixture','message:Q-garden-3#0','message:Q-garden-3','message',0,'chat','C-garden','What keeps snails off the lettuce?','','2026-12-01T13:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(18,'cust-fixture','message:R-garden-1#0','message:R-garden-1','message',0,'chat','C-garden','Plant garlic in October, three weeks before the ground freezes.','','2026-12-01T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(19,'cust-fixture','message:R-garden-2#0','message:R-garden-2','message',0,'chat','C-garden','That is early blight, a fungus. Remove the lower leaves, water at the base and rotate the bed next year.','','2026-12-01T12:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(20,'cust-fixture','message:R-garden-3#0','message:R-garden-3','message',0,'chat','C-garden','Copper tape around the bed and beer traps. Water in the morning.','','2026-12-01T14:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(21,'cust-fixture','message:Q-kitchen-1#0','message:Q-kitchen-1','message',0,'chat','C-kitchen','Why is my sourdough bread so dense?','','2026-12-01T16:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(22,'cust-fixture','message:Q-kitchen-2#0','message:Q-kitchen-2','message',0,'chat','C-kitchen','How do I descale the kettle?','','2026-12-01T18:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(23,'cust-fixture','message:R-kitchen-1#0','message:R-kitchen-1','message',0,'chat','C-kitchen','The dough was underproofed. Let it rise until it has grown by half, longer in a cold kitchen.','','2026-12-01T17:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(24,'cust-fixture','message:R-kitchen-2#0','message:R-kitchen-2','message',0,'chat','C-kitchen','Boil water with two spoons of citric acid, wait an hour and rinse.','','2026-12-01T19:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(25,'cust-fixture','message:Q-work-1#0','message:Q-work-1','message',0,'chat','C-work','Summarise the budget review from Thursday','','2026-12-01T21:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(26,'cust-fixture','message:Q-work-2#0','message:Q-work-2','message',0,'chat','C-work','Draft a polite answer to a supplier who raised the price','','2026-12-01T23:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(27,'cust-fixture','message:R-work-1#0','message:R-work-1','message',0,'chat','C-work','Marketing is eight percent over plan, travel is under. The board wants a new forecast by the end of the month.','','2026-12-01T22:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(28,'cust-fixture','message:R-work-2#0','message:R-work-2','message',0,'chat','C-work','Thank you for telling us early. We would like to keep the old price for this quarter and talk about volume.','','2026-12-02T00:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(29,'cust-fixture','message:Q-health-1#0','message:Q-health-1','message',0,'chat','C-health','I wake up at three every night, what can I do?','','2026-12-02T02:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(30,'cust-fixture','message:Q-health-2#0','message:Q-health-2','message',0,'chat','C-health','Is a standing desk good for back pain?','','2026-12-02T04:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(31,'cust-fixture','message:R-health-1#0','message:R-health-1','message',0,'chat','C-health','Keep the same bedtime, no screens in bed and no coffee after noon. Get up when you cannot fall asleep again.','','2026-12-02T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(32,'cust-fixture','message:R-health-2#0','message:R-health-2','message',0,'chat','C-health','Changing position helps more than standing. Alternate every half hour.','','2026-12-02T05:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(33,'cust-fixture','message:Q-german-1#0','message:Q-german-1','message',0,'chat','C-german','Wie wechsle ich den Fahrradschlauch am Hinterrad?','','2026-12-02T07:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(34,'cust-fixture','message:R-german-1#0','message:R-german-1','message',0,'chat','C-german','Rad ausbauen, Mantel mit zwei Hebern abziehen, neuen Schlauch leicht aufpumpen und einlegen.','','2026-12-02T08:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(35,'cust-fixture','message:Q-money-1#0','message:Q-money-1','message',0,'chat','C-money','Which receipts do I keep for the home office deduction?','','2026-12-02T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(36,'cust-fixture','message:R-money-1#0','message:R-money-1','message',0,'chat','C-money','Rent, electricity and internet bills, and a floor plan that shows the room. Keep them for seven years.','','2026-12-02T11:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(37,'cust-fixture','message:Q-open-1#0','message:Q-open-1','message',0,'chat','C-open','Which ferry goes to the Westman Islands on Sunday?','','2026-12-02T13:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(38,'cust-fixture','message:Q-parser-1#0','message:Q-parser-1','message',0,'build','C-parser','Where is useVersionedDraft called?','useVersionedDraft','2026-12-02T15:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(39,'cust-fixture','message:Q-parser-2#0','message:Q-parser-2','message',0,'build','C-parser','The tests time out in CI','','2026-12-02T17:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(40,'cust-fixture','message:Q-parser-3#0','message:Q-parser-3','message',0,'build','C-parser','Rename parse_config to load_settings','parse_config load_settings','2026-12-02T19:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(41,'cust-fixture','message:R-parser-1#0','message:R-parser-1','message',0,'build','C-parser','In src/editor/InstructionEditor.tsx and in src/editor/PartEditor.tsx, both on save.','src/editor/InstructionEditor.tsx src/editor/PartEditor.tsx','2026-12-02T16:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(42,'cust-fixture','message:R-parser-2#0','message:R-parser-2','message',0,'build','C-parser','The fake server never closes its socket. Close it in tearDown and lower the timeout to five seconds.','tearDown','2026-12-02T18:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(43,'cust-fixture','message:R-parser-3#0','message:R-parser-3','message',0,'build','C-parser','Renamed in config.py and in its twelve callers; the old name is gone.','config.py','2026-12-02T20:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(44,'cust-fixture','message:Q-database-1#0','message:Q-database-1','message',0,'build','C-database','The orders page takes four seconds','','2026-12-02T22:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(45,'cust-fixture','message:R-database-1#0','message:R-database-1','message',0,'build','C-database','The query scans the whole orders table. An index on customer_id and created_at brings it to thirty milliseconds.','customer_id created_at','2026-12-02T23:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(46,'cust-fixture','memory:MEM#peanuts#0','memory:MEM#peanuts','memory',0,NULL,NULL,'Is allergic to peanuts','','2026-12-03T00:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(47,'cust-fixture','memory:MEM#window#0','memory:MEM#window','memory',0,NULL,NULL,'Prefers window seats on trains and planes','','2026-12-03T01:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(48,'cust-fixture','memory:MEM#daughter#0','memory:MEM#daughter','memory',0,NULL,NULL,'The daughter Mila is seven and plays the cello','','2026-12-03T02:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(49,'cust-fixture','memory:MEM#jazz#0','memory:MEM#jazz','memory',0,NULL,NULL,'Likes jazz from the fifties','','2026-12-03T03:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(50,'cust-fixture','memory:MEM#vegetarian#0','memory:MEM#vegetarian','memory',0,NULL,NULL,'Eats no meat, but fish on Fridays','','2026-12-03T04:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(51,'cust-fixture','memory:MEM#berlin#0','memory:MEM#berlin','memory',0,NULL,NULL,'Moved from Berlin to Lisbon in 2024','','2026-12-03T05:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(52,'cust-fixture','memory:MEM#python#0','memory:MEM#python','memory',0,NULL,NULL,'Writes Python at work and wants type hints in every example','','2026-12-03T06:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(53,'cust-fixture','memory:MEM#runner#0','memory:MEM#runner','memory',0,NULL,NULL,'Trains for a half marathon in spring','','2026-12-03T07:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(54,'cust-fixture','instruction:I-haiku#0','instruction:I-haiku','instruction',0,NULL,NULL,'Haiku

Answer every question in the form of a haiku.

poetry short','','2026-12-03T08:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(55,'cust-fixture','instruction:I-review#0','instruction:I-review','instruction',0,NULL,NULL,'Code reviewer

Read the diff, name bugs first, then risks, then style. Quote the line you mean.

code','','2026-12-03T09:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(56,'cust-fixture','instruction:I-kitchen#0','instruction:I-kitchen','instruction',0,NULL,NULL,'Kitchen helper

Give quantities in grams and say how long each step takes.

cooking','','2026-12-03T10:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(57,'cust-fixture','part:P-tone#0','part:P-tone','part',0,NULL,NULL,'Tone

Be warm and brief, no exclamation marks.','','2026-12-03T11:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(58,'cust-fixture','part:P-json#0','part:P-json','part',0,NULL,NULL,'Strict JSON

Return one JSON object and nothing around it.','','2026-12-03T12:00:00Z','granite-embedding-small-english-r2');
INSERT INTO "search_chunks" VALUES(59,'cust-other','message:Q-other#0','message:Q-other','message',0,'chat','C-other','Is garlic good for sailors?','','2026-12-01T00:00:01Z','voyage/voyage-4-large');
INSERT INTO "vector_collections" VALUES('granite-embedding-small-english-r2','vec_81bac0f2a1f1fef0',4,NULL,'{"chunk_chars": 2000, "chunker": "paragraph-pack/v1", "note_whole_chars": 2000, "overlap": 0}',1798529755176);
INSERT INTO "vector_collections" VALUES('voyage/voyage-4-large','vec_c32aa143d3ec4f79',4,NULL,'{"chunk_chars": 2000, "chunker": "paragraph-pack/v1", "note_whole_chars": 2000, "overlap": 0}',1798529755180);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('note:blog/memory/deploy.md#0','agent-data','note:blog/memory/deploy.md',0,'note',NULL,'{"scope": "ws-blog", "parent": null}',1798529755177,X'11389D2C9839F637',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('note:shop/memory/payments.md#0','agent-data','note:shop/memory/payments.md',0,'note',NULL,'{"scope": "ws-shop", "parent": null}',1798529755177,X'18392E355E342839',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('turn:codex/s2:1#0','agent-data','turn:codex/s2:1',0,'turn',NULL,'{"scope": "ws-blog", "parent": "codex/s2"}',1798529755177,X'E238CD291838D238',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('turn:claude/s1:2#0','agent-data','turn:claude/s1:2',0,'turn',NULL,'{"scope": "ws-shop", "parent": "claude/s1"}',1798529755177,X'C031B53A1738AA2B',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('turn:claude/s1:1#0','agent-data','turn:claude/s1:1',0,'turn',NULL,'{"scope": "ws-shop", "parent": "claude/s1"}',1798529755177,X'53388738DE371B36',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('part:P-json#0','cust-fixture','part:P-json',0,'part',NULL,'{"scope": null, "parent": null}',1798529755178,X'4A32D6382439DA36',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('part:P-tone#0','cust-fixture','part:P-tone',0,'part',NULL,'{"scope": null, "parent": null}',1798529755178,X'9D3820382D355B38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('instruction:I-kitchen#0','cust-fixture','instruction:I-kitchen',0,'instruction',NULL,'{"scope": null, "parent": null}',1798529755178,X'AC306D30783BBC34',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('instruction:I-review#0','cust-fixture','instruction:I-review',0,'instruction',NULL,'{"scope": null, "parent": null}',1798529755178,X'8736E632053B3030',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('instruction:I-haiku#0','cust-fixture','instruction:I-haiku',0,'instruction',NULL,'{"scope": null, "parent": null}',1798529755178,X'4A38242B22395D38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#runner#0','cust-fixture','memory:MEM#runner',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'AB37E339482E7D37',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#python#0','cust-fixture','memory:MEM#python',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'7B3B2E3586296030',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#berlin#0','cust-fixture','memory:MEM#berlin',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'1D3600002437793A',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#vegetarian#0','cust-fixture','memory:MEM#vegetarian',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'82364638FD346139',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#jazz#0','cust-fixture','memory:MEM#jazz',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'E038C6352A344139',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#daughter#0','cust-fixture','memory:MEM#daughter',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'4635EF340833EB3A',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#window#0','cust-fixture','memory:MEM#window',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'3B35023A382E8638',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('memory:MEM#peanuts#0','cust-fixture','memory:MEM#peanuts',0,'memory',NULL,'{"scope": null, "parent": null}',1798529755178,X'423A1F36DD342D36',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-database-1#0','cust-fixture','message:R-database-1',0,'message',NULL,'{"scope": "build", "parent": "C-database"}',1798529755178,X'8C3662372A393537',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-database-1#0','cust-fixture','message:Q-database-1',0,'message',NULL,'{"scope": "build", "parent": "C-database"}',1798529755178,X'57399239AC33362F',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-parser-3#0','cust-fixture','message:R-parser-3',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755178,X'B0322D37523ACA35',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-parser-3#0','cust-fixture','message:Q-parser-3',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755179,X'A8392E266A24A839',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-parser-2#0','cust-fixture','message:R-parser-2',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755179,X'A733193670389A39',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-parser-2#0','cust-fixture','message:Q-parser-2',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755179,X'D4379B3A67287734',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-parser-1#0','cust-fixture','message:R-parser-1',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755179,X'F935733567385139',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-parser-1#0','cust-fixture','message:Q-parser-1',0,'message',NULL,'{"scope": "build", "parent": "C-parser"}',1798529755179,X'9F34C939FE38D72B',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-open-1#0','cust-fixture','message:Q-open-1',0,'message',NULL,'{"scope": "chat", "parent": "C-open"}',1798529755179,X'BE376633DB377E39',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-money-1#0','cust-fixture','message:R-money-1',0,'message',NULL,'{"scope": "chat", "parent": "C-money"}',1798529755179,X'4D39CC35A4372E37',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-money-1#0','cust-fixture','message:Q-money-1',0,'message',NULL,'{"scope": "chat", "parent": "C-money"}',1798529755179,X'77369B37113A1132',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-german-1#0','cust-fixture','message:R-german-1',0,'message',NULL,'{"scope": "chat", "parent": "C-german"}',1798529755179,X'5339D92261393135',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-german-1#0','cust-fixture','message:Q-german-1',0,'message',NULL,'{"scope": "chat", "parent": "C-german"}',1798529755179,X'2632F52F982FBB3B',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-health-2#0','cust-fixture','message:R-health-2',0,'message',NULL,'{"scope": "chat", "parent": "C-health"}',1798529755179,X'DC360037BB395735',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-health-2#0','cust-fixture','message:Q-health-2',0,'message',NULL,'{"scope": "chat", "parent": "C-health"}',1798529755179,X'7B386434B4359139',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-health-1#0','cust-fixture','message:R-health-1',0,'message',NULL,'{"scope": "chat", "parent": "C-health"}',1798529755179,X'0338813786351E39',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-health-1#0','cust-fixture','message:Q-health-1',0,'message',NULL,'{"scope": "chat", "parent": "C-health"}',1798529755179,X'B93823391534AF36',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-work-2#0','cust-fixture','message:R-work-2',0,'message',NULL,'{"scope": "chat", "parent": "C-work"}',1798529755179,X'C5291F398037DB38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-work-2#0','cust-fixture','message:Q-work-2',0,'message',NULL,'{"scope": "chat", "parent": "C-work"}',1798529755179,X'6D31F339A537F836',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-work-1#0','cust-fixture','message:R-work-1',0,'message',NULL,'{"scope": "chat", "parent": "C-work"}',1798529755179,X'5939EC3905239B2C',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-work-1#0','cust-fixture','message:Q-work-1',0,'message',NULL,'{"scope": "chat", "parent": "C-work"}',1798529755179,X'5535AF39D72FDC38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-kitchen-2#0','cust-fixture','message:R-kitchen-2',0,'message',NULL,'{"scope": "chat", "parent": "C-kitchen"}',1798529755179,X'E6358B364227AD3A',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-kitchen-2#0','cust-fixture','message:Q-kitchen-2',0,'message',NULL,'{"scope": "chat", "parent": "C-kitchen"}',1798529755179,X'D4305C35D5399F38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-kitchen-1#0','cust-fixture','message:R-kitchen-1',0,'message',NULL,'{"scope": "chat", "parent": "C-kitchen"}',1798529755179,X'36393823B0393E34',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-kitchen-1#0','cust-fixture','message:Q-kitchen-1',0,'message',NULL,'{"scope": "chat", "parent": "C-kitchen"}',1798529755179,X'FC3857388C305D38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-garden-3#0','cust-fixture','message:R-garden-3',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'EC38DE351136B038',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-garden-3#0','cust-fixture','message:Q-garden-3',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'CA3A24353824B936',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-garden-2#0','cust-fixture','message:R-garden-2',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'EA3626370438D038',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-garden-2#0','cust-fixture','message:Q-garden-2',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'7838E138FA2E6A38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-garden-1#0','cust-fixture','message:R-garden-1',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'8A337A3BAF2D0434',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-garden-1#0','cust-fixture','message:Q-garden-1',0,'message',NULL,'{"scope": "chat", "parent": "C-garden"}',1798529755179,X'282ED938B3383938',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-3#0','cust-fixture','message:R-iceland-3',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755179,X'C838343A5F325F2A',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-iceland-3#0','cust-fixture','message:Q-iceland-3',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755179,X'66384B380B362238',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-2#0','cust-fixture','message:R-iceland-2',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755179,X'993945252E377238',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-iceland-2#0','cust-fixture','message:Q-iceland-2',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755179,X'BA364935C538CA38',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-1#3','cust-fixture','message:R-iceland-1',3,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755180,X'793548386A37F138',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-1#2','cust-fixture','message:R-iceland-1',2,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755180,X'1B389639C7346536',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-1#1','cust-fixture','message:R-iceland-1',1,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755180,X'4337A4384E394B30',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:R-iceland-1#0','cust-fixture','message:R-iceland-1',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755180,X'4F2D6836F43A7234',0);
INSERT INTO "vec_81bac0f2a1f1fef0" VALUES('message:Q-iceland-1#0','cust-fixture','message:Q-iceland-1',0,'message',NULL,'{"scope": "chat", "parent": "C-iceland"}',1798529755180,X'F5396D347731AA38',0);
INSERT INTO "vec_c32aa143d3ec4f79" VALUES('message:Q-other#0','cust-other','message:Q-other',0,'message',NULL,'{"scope": "chat", "parent": "C-other"}',1798529755181,X'561A13398633E439',0);
INSERT INTO engine_meta VALUES('search_schema', '1');

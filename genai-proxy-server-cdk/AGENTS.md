# genai-proxy-server-cdk: contract for the proxy's AWS stacks (CDK, TypeScript)

Read the root `AGENTS.md` first. These stacks hold every customer's data (46 DynamoDB tables,
the attachments bucket, the KMS keys) and the identities that can read it.

## Stacks (`lib/`)

`dynamodb-stack.ts` (tables via `createDefaultDynamoDbTable` from `@genflowly/cdk-commons`; a new
table is also added to `dynamoDbTableList`), `kms-stack.ts`, `s3-stack.ts`, `flyio-iam-stack.ts`
(the Fly apps' AWS identities), `oneTimeDeploymentPerStage-stack.ts`, `support-stack.ts`.

## Rules

- No `CfnOutput` whose value derives from a secret (`secretAccessKey`, `attrSecretAccessKey`,
  `unsafeUnwrap()`, a `SecretValue`): outputs are printed by every deploy and readable by anyone
  who can describe the stack (semgrep `cdk-secret-output`, F-01). Long-lived access keys are being
  replaced by roles (GitHub OIDC, Fly OIDC); never add a new `iam.AccessKey`.
- Tables: PITR, KMS (customer-managed key) encryption and deletion protection. Buckets: Block
  Public Access, `enforceSSL`, versioning, access logging. Every log group has a retention.
- IAM names its resources and actions; no `*` resource on data or `kms:*` actions, no
  `dynamodb:Scan` unless a job truly needs it. A KMS grant says which key and which operation
  (the tests in `test/flyio-iam-stack.test.ts` pin them: extend them with every grant).
- A change to a table's keys or indexes updates the proxy's contract-test schema:
  `npm run ddb-schema` then `npm run ddb-schema:check`.

## Commands

```sh
npm ci
npm test                                   # node:test, test/*.test.ts
npx cdk synth --quiet                      # STAGE unset = beta
STAGE=production npx cdk synth --quiet
npm run ddb-schema:check
```

Deploys run in CI only; never `cdk deploy` from a workstation or an agent session.

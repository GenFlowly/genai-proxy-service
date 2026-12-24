/**
 * Exports every DynamoDB table's key schema, GSIs and TTL attribute from the
 * synthesized DynamoDBStack template to the proxy's contract-test fixture,
 * genai-proxy-server/src/test/resources/ddb-schema.json, which the proxy's
 * DynamoDB Local tests create their tables from. No AWS credentials needed.
 *
 *   npm run ddb-schema          writes the file
 *   npm run ddb-schema:check    exits 1 when the committed file is stale (CI)
 *
 * Both fail when a table is missing from the stack's dynamoDbTableList (the
 * proxy's IAM grants).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { DynamoDBStack } from '../lib/dynamodb-stack';

const OUTPUT = path.resolve(
    __dirname,
    '../../genai-proxy-server/src/test/resources/ddb-schema.json'
);

type Json = Record<string, any>;

function literal(value: unknown, what: string): string {
    if (typeof value !== 'string') {
        throw new Error(`${what} is not a literal string in the template: ${JSON.stringify(value)}`);
    }
    return value;
}

function tableSchema(properties: Json): Json {
    const tableName = literal(properties.TableName, 'TableName');
    const schema: Json = {
        TableName: tableName,
        AttributeDefinitions: [...properties.AttributeDefinitions].sort((a: Json, b: Json) =>
            a.AttributeName.localeCompare(b.AttributeName)
        ),
        KeySchema: properties.KeySchema,
        GlobalSecondaryIndexes: (properties.GlobalSecondaryIndexes ?? []).map((gsi: Json) => ({
            IndexName: literal(gsi.IndexName, `${tableName} IndexName`),
            KeySchema: gsi.KeySchema,
            Projection: gsi.Projection,
        })),
    };
    const ttl = properties.TimeToLiveSpecification;
    if (ttl?.Enabled) {
        schema.TimeToLiveAttribute = literal(ttl.AttributeName, `${tableName} TTL attribute`);
    }
    return schema;
}

/** Every table the stack defines must be in dynamoDbTableList, which FlyioIamStack grants the proxy. */
function checkGranted(stack: DynamoDBStack, tableNames: string[]): void {
    const granted = new Set(
        stack.dynamoDbTableList.map((table) => {
            // A table referenced by name (a grant slot) has no CfnTable of its own.
            const defined = table.node.defaultChild as cdk.aws_dynamodb.CfnTable | undefined;
            return literal(defined ? defined.tableName : table.tableName, 'dynamoDbTableList TableName');
        })
    );
    const missing = tableNames.filter((name) => !granted.has(name));
    if (missing.length > 0) {
        throw new Error(`Not in dynamoDbTableList, so the proxy has no IAM grant on them: ${missing.join(', ')}`);
    }
}

function render(): string {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddb-schema-'));
    let template: Json;
    let stack: DynamoDBStack;
    try {
        const app = new cdk.App({ outdir });
        stack = new DynamoDBStack(app, 'DynamoDBStack', {});
        template = app.synth().getStackByName(stack.stackName).template;
    } finally {
        fs.rmSync(outdir, { recursive: true, force: true });
    }
    const tables = Object.values(template.Resources as Json)
        .filter((resource: Json) => resource.Type === 'AWS::DynamoDB::Table')
        .map((resource: Json) => tableSchema(resource.Properties))
        .sort((a, b) => a.TableName.localeCompare(b.TableName));
    checkGranted(stack, tables.map((table) => table.TableName));
    return JSON.stringify({ tables }, null, 2) + '\n';
}

const rendered = render();
if (process.argv.includes('--check')) {
    const committed = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8') : '';
    if (committed !== rendered) {
        console.error(
            `${path.relative(process.cwd(), OUTPUT)} is stale: run \`npm run ddb-schema\` in genai-proxy-server-cdk and commit the result.`
        );
        process.exit(1);
    }
    console.log('ddb-schema.json matches the CDK tables.');
} else {
    fs.writeFileSync(OUTPUT, rendered);
    console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)}`);
}

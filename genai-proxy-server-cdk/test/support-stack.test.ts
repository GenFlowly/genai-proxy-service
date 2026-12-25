import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { SUPPORT_ROUTE_THROTTLE, SUPPORT_STAGE_THROTTLE, SupportStack } from '../lib/support-stack';

for (const stage of [STAGES.BETA, STAGES.PROD]) {
    test(`${stage}: POST /support has its own throttle under the stage's (UA-725)`, () => {
        const app = new cdk.App();
        const stack = new SupportStack(app, `SupportStack-${stage}`, {
            stage,
            supportEmails: 'support@example.com',
            auth0Domain: 'tenant.example.com',
            auth0Audience: 'https://api.example.com',
        });
        const stages = Template.fromStack(stack).findResources('AWS::ApiGatewayV2::Stage');
        const [properties] = Object.values(stages).map((s: any) => s.Properties);
        assert.deepEqual(properties.DefaultRouteSettings, {
            ThrottlingRateLimit: SUPPORT_STAGE_THROTTLE.rateLimit,
            ThrottlingBurstLimit: SUPPORT_STAGE_THROTTLE.burstLimit,
        });
        assert.deepEqual(properties.RouteSettings, {
            'POST /support': {
                ThrottlingRateLimit: SUPPORT_ROUTE_THROTTLE.rateLimit,
                ThrottlingBurstLimit: SUPPORT_ROUTE_THROTTLE.burstLimit,
            },
        });
        assert.ok(SUPPORT_ROUTE_THROTTLE.rateLimit < SUPPORT_STAGE_THROTTLE.rateLimit);
        assert.ok(SUPPORT_ROUTE_THROTTLE.burstLimit < SUPPORT_STAGE_THROTTLE.burstLimit);
    });
}

import * as cdk from 'aws-cdk-lib';
import { STAGES } from '@genflowly/cdk-commons';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { RESOURCE_NAMES } from './constants';

/** The topic of the index's alarms, which IndexDataStack makes. */
export const alertsTopicName = (stage: STAGES) => `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-alerts`;
export const ALERTS_TOPIC_ID = 'AlertsTopic';

/** encoding_library/observability/metrics.py writes every metric of ours under this name. */
export const METRICS_NAMESPACE = 'GenFlowly';

export interface IndexAlarmProps {
    alarmName: string;
    /** What it means and what to do, for the person who gets the mail. */
    alarmDescription: string;
    metric: cloudwatch.IMetric;
    /** The alarm is on from this value; 1 when not given. */
    threshold?: number;
    comparisonOperator?: cloudwatch.ComparisonOperator;
    /** The periods it looks back over, so also how many without a breach end the alarm; 1 when not given. */
    quietPeriods?: number;
    /** How many of these must breach to raise it; 1 when not given. */
    breaches?: number;
    /** Set when no data is bad news. */
    missingIsBreaching?: boolean;
}

/** An alarm that mails the topic's subscribers. One breach raises it, and no data is good news, unless said otherwise. */
export const indexAlarm = (stack: cdk.Stack, stage: STAGES, id: string, props: IndexAlarmProps): cloudwatch.Alarm => {
    const topic = (stack.node.tryFindChild(ALERTS_TOPIC_ID) as sns.ITopic | undefined)
        ?? sns.Topic.fromTopicArn(stack, ALERTS_TOPIC_ID, stack.formatArn({ service: 'sns', resource: alertsTopicName(stage) }));
    const alarm = new cloudwatch.Alarm(stack, id, {
        alarmName: props.alarmName,
        alarmDescription: props.alarmDescription,
        metric: props.metric,
        threshold: props.threshold ?? 1,
        comparisonOperator: props.comparisonOperator ?? cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: props.quietPeriods ?? 1,
        datapointsToAlarm: props.breaches ?? 1,
        treatMissingData: props.missingIsBreaching ? cloudwatch.TreatMissingData.BREACHING : cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new cwactions.SnsAction(topic));
    return alarm;
};

/**
 * All points of one of our metrics, or those with one label's value. An alarm on the metric itself would
 * have to name every label it has, and see nothing once the library adds one.
 */
export const pointsOf = (metric: string, label?: [name: string, value: string], period = cdk.Duration.minutes(5)): cloudwatch.IMetric =>
    new cloudwatch.MathExpression({
        expression: `SELECT SUM("${metric}") FROM "${METRICS_NAMESPACE}"${label ? ` WHERE "${label[0]}" = '${label[1]}'` : ''}`,
        label: label ? `${metric} ${label[1]}` : metric,
        usingMetrics: {},
        period,
    });

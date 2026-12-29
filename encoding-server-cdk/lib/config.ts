import * as logs from 'aws-cdk-lib/aws-logs';

/** A positive number from the environment, or the default when unset. */
export function positiveNumberFromEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be a positive number, got: ${raw}`);
    }
    return value;
}

/** A CloudWatch Logs retention (days) from the environment, or the default when unset; never infinite. */
export function retentionDaysFromEnv(name: string, fallback: logs.RetentionDays): logs.RetentionDays {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    const allowed = Object.values(logs.RetentionDays).filter(
        (days): days is logs.RetentionDays => typeof days === 'number' && days !== logs.RetentionDays.INFINITE
    );
    if (!allowed.includes(value as logs.RetentionDays)) {
        throw new Error(`${name} must be one of ${allowed.join(', ')} (days), got: ${raw}`);
    }
    return value as logs.RetentionDays;
}

/** An IAM user's or role's ARN from the environment, undefined when unset. */
export function iamPrincipalFromEnv(name: string): string | undefined {
    const arn = process.env[name]?.trim() || undefined;
    if (arn && !/^arn:aws:iam::\d{12}:(user|role)\/[\w+=,.@/-]+$/.test(arn)) {
        throw new Error(`${name} must be an IAM user or role ARN, got: ${arn}`);
    }
    return arn;
}

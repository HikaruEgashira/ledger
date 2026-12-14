import { describe, expect, it } from "bun:test";
import { awsProfiles, taskWorkerEnv } from "./aws-profiles.ts";

describe("aws profiles", () => {
  it("keeps only read-only profiles of 12-digit accounts", () => {
    expect(awsProfiles({ aws_profiles: { "201155405126": "stg/AWSReadOnlyAccess", "199108835879": "prod/Admin", abc: "x/ReadOnly", "123456789012": "dev-readonly" } }))
      .toEqual({ "201155405126": "stg/AWSReadOnlyAccess", "123456789012": "dev-readonly" });
    expect(awsProfiles({})).toEqual({});
  });
  it("strips inherited credentials and passes the map", () => {
    const env = taskWorkerEnv({ PATH: "/bin", AWS_PROFILE: "admin", AWS_SECRET_ACCESS_KEY: "s" }, { "201155405126": "stg/ReadOnly" });
    expect(env).toEqual({ PATH: "/bin", LEDGER_AWS_PROFILES: '{"201155405126":"stg/ReadOnly"}' });
    expect(taskWorkerEnv({ AWS_PROFILE: "admin" }, {})).toEqual({});
  });
});

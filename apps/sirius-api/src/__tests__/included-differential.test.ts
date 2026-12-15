import { test, expect } from 'bun:test';
import { runDifferential } from './differential-harness';

// Issue #54 differential: clients WITHOUT the 'agentic' opt-in must see
// unchanged admission, pricing and hold behaviour. runDifferential drives a
// public STRICT client (JSON and streamed) and a project-source CONSERVATIVE
// client without the opt-in through the real ingress stack and returns a
// deterministic record of admission outcomes, reserved caps, settlement and
// hold behaviour. The pinned literal below was produced by running the SAME
// harness file against main (the base of draft PR #51); the two outputs were
// verified byte-identical. The harness imports only modules main has, so it
// runs unchanged in a main checkout. Re-run both sides to refresh it: the
// literals pin main's behaviour, so any drift in admission, reserved cap,
// settlement or hold for non-opted clients fails this test.
const PINNED: Record<string, unknown> =
{
  "phaseA": {
    "manifestHash": "3817f5dc21c0ec220fca4509f221b49790b3ab48204968fd9eef2babd1cf61af",
    "wrongToken": {
      "status": 401,
      "code": "unauthorized"
    },
    "approvedJson": 200,
    "auditAfterApproved": {
      "state": "ready",
      "openAttempts": 0,
      "heldNanos": "0",
      "spentNanos": "150000"
    },
    "repeat": {
      "status": 409,
      "code": "admission_refused"
    },
    "repeatDifferentKey": {
      "status": 409,
      "code": "admission_refused"
    },
    "unapproved": {
      "status": 403,
      "code": "unapproved_input"
    },
    "toolsRefused": {
      "status": 422,
      "code": "unsupported_request"
    },
    "streamStatus": 200,
    "streamInflight": {
      "state": "held",
      "openAttempts": 1,
      "heldNanos": "263268000",
      "spentNanos": "150000"
    },
    "firstFrame": "data: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"APPROVED\"}\n\n",
    "auditAfterStream": {
      "state": "ready",
      "openAttempts": 0,
      "heldNanos": "0",
      "spentNanos": "300000"
    }
  },
  "phaseB": {
    "manifestHash": "de2bffc60b5a63773fec70d98958b8620937fc5c7cd13a8b8c616d28e82f3d22",
    "wrongToken": {
      "status": 401,
      "code": "unauthorized"
    },
    "scopedOk": 200,
    "auditAfterScoped": {
      "state": "ready",
      "openAttempts": 0,
      "heldNanos": "0",
      "spentNanos": "2500"
    },
    "agenticShapedRefused": {
      "status": 403,
      "code": "unapproved_input"
    },
    "wrongProject": {
      "status": 403,
      "code": "unapproved_input"
    },
    "secretText": {
      "status": 403,
      "code": "unapproved_input"
    },
    "auditAfterRefusals": {
      "state": "ready",
      "openAttempts": 0,
      "heldNanos": "0",
      "spentNanos": "2500"
    },
    "protocolMismatch": {
      "status": 422,
      "code": "unsupported_protocol"
    },
    "capStatus": 200,
    "capInflight": {
      "state": "held",
      "openAttempts": 1,
      "heldNanos": "627560000",
      "spentNanos": "2500"
    },
    "auditAfterCap": {
      "state": "ready",
      "openAttempts": 0,
      "heldNanos": "0",
      "spentNanos": "5000"
    },
    "holdStatus": 503,
    "holdAudit": {
      "state": "held",
      "openAttempts": 1,
      "heldNanos": "627560000",
      "spentNanos": "5000"
    },
    "holdRetryStatus": 409,
    "holdAuditAfterRetry": {
      "state": "held",
      "openAttempts": 1,
      "heldNanos": "627560000",
      "spentNanos": "5000"
    },
    "upstreamCalls": 1
  }
}
  ;

test('non-opted clients match main exactly: admission, reserved cap, settlement, hold', async () => {
  expect(await runDifferential()).toEqual(PINNED);
});

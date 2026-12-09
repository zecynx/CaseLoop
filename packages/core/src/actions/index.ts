// Domain actions register themselves here as they land (token.* in Task 7,
// member.* in Task 8). The command layer itself stays domain-agnostic.
import {
  confirmAttributionAction,
  listAttributionsAction,
  rejectAttributionAction,
  runAttributionAction,
  submitAttributionAction,
} from "./attribution";
import {
  createCaseAction,
  getCaseAction,
  listCasesAction,
  transitionCaseAction,
} from "./case";
import {
  caseExportAction,
  caseStatsByVariantAction,
  caseSummaryAction,
} from "./case-reporting";
import {
  createConnectorAction,
  deleteConnectorAction,
  listConnectorsAction,
  testConnectorAction,
  updateConnectorAction,
} from "./connector";
import {
  createLlmProviderAction,
  deleteLlmProviderAction,
  listLlmProvidersAction,
  testLlmProviderAction,
  updateLlmProviderAction,
} from "./llm-provider";
import {
  disableMemberAction,
  inviteMemberAction,
  listMembersAction,
  resetMemberPasswordAction,
  updateMemberAction,
} from "./member";
import {
  createPatrolQueryAction,
  createPatrolTaskAction,
  deletePatrolQueryAction,
  deletePatrolTaskAction,
  getPatrolTaskAction,
  listPatrolHitsAction,
  listPatrolQueriesAction,
  listPatrolTasksAction,
  openPatrolCaseAction,
  runPatrolTaskAction,
  updatePatrolTaskAction,
} from "./patrol";
import { getPlaybookAction, updatePlaybookAction } from "./playbook";
import { listPatrolRunsAction } from "./patrol-runs";
import {
  listRegressionRunsAction,
  runRegressionAction,
} from "./regression";
import {
  deleteQjIntegrationAction,
  getQjIntegrationAction,
  setQjIntegrationAction,
} from "./qj-integration";
import {
  captureSnapshotAction,
  getSnapshotAction,
  listSnapshotsAction,
} from "./snapshot";
import {
  createTokenAction,
  listTokensAction,
  revokeTokenAction,
} from "./token";
import { listTrustAction, setTrustAction } from "./trust";
import { registerAction } from "./registry";

registerAction(createTokenAction);
registerAction(listTokensAction);
registerAction(revokeTokenAction);
registerAction(inviteMemberAction);
registerAction(listMembersAction);
registerAction(updateMemberAction);
registerAction(resetMemberPasswordAction);
registerAction(disableMemberAction);
registerAction(createCaseAction);
registerAction(listCasesAction);
registerAction(getCaseAction);
registerAction(transitionCaseAction);
registerAction(caseSummaryAction);
registerAction(caseExportAction);
registerAction(caseStatsByVariantAction);
registerAction(openPatrolCaseAction);
registerAction(createPatrolQueryAction);
registerAction(listPatrolQueriesAction);
registerAction(deletePatrolQueryAction);
registerAction(createPatrolTaskAction);
registerAction(listPatrolTasksAction);
registerAction(getPatrolTaskAction);
registerAction(updatePatrolTaskAction);
registerAction(deletePatrolTaskAction);
registerAction(runPatrolTaskAction);
registerAction(listPatrolHitsAction);
registerAction(listPatrolRunsAction);
registerAction(submitAttributionAction);
registerAction(confirmAttributionAction);
registerAction(rejectAttributionAction);
registerAction(runAttributionAction);
registerAction(listAttributionsAction);
registerAction(createConnectorAction);
registerAction(listConnectorsAction);
registerAction(updateConnectorAction);
registerAction(deleteConnectorAction);
registerAction(testConnectorAction);
registerAction(createLlmProviderAction);
registerAction(listLlmProvidersAction);
registerAction(updateLlmProviderAction);
registerAction(deleteLlmProviderAction);
registerAction(testLlmProviderAction);
registerAction(captureSnapshotAction);
registerAction(listSnapshotsAction);
registerAction(getSnapshotAction);
registerAction(listTrustAction);
registerAction(setTrustAction);
registerAction(getPlaybookAction);
registerAction(updatePlaybookAction);
registerAction(runRegressionAction);
registerAction(listRegressionRunsAction);
registerAction(setQjIntegrationAction);
registerAction(getQjIntegrationAction);
registerAction(deleteQjIntegrationAction);

export * from "./types";
export * from "./registry";
export * from "./dispatch";

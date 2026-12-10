// Which commit this build is. /health names it so a drift check can compare the live
// build to master (the-foundry `npm run drift`, DevDesk #271).
//
// The box deploy (deploy/box/deploy.sh) builds from `git archive <sha>`; .gitattributes
// marks this file export-subst, so git writes the full commit into ARCHIVED below at
// archive time. Railway sets RAILWAY_GIT_COMMIT_SHA instead. A plain checkout (tests,
// dev) has neither, and /health then says commit: null — never a made-up value.
const ARCHIVED = "$Format:%H$";
const FULL = /^[0-9a-f]{40}$/;

export const buildCommit = (env = {}) => {
  if (FULL.test(ARCHIVED)) return ARCHIVED;
  const railway = String(env.RAILWAY_GIT_COMMIT_SHA || "").trim().toLowerCase();
  return FULL.test(railway) ? railway : null;
};

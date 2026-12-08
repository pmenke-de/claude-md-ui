import type { RevisionInfo } from '../../shared/api.ts';
import { useRevertText } from './data.ts';
import { kindLabel } from './format.ts';

/** Kind of a revision as text; a `revert` names the restored state. */
export function KindText({ revision, known }: { revision: RevisionInfo; known?: RevisionInfo[] }) {
  const revert = useRevertText(revision, known);
  return <>{revert ?? kindLabel(revision.kind)}</>;
}

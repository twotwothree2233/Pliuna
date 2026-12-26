import { WorkspaceIcon } from './WorkspaceIcon'

export function GenerationPreview({ label }: { label?: string }) {
  return <div className="generation-preview" role={label ? 'status' : undefined} aria-hidden={!label}>
    {label && <div><WorkspaceIcon name="sparkle" />{label}</div>}
    <div className="generation-lines" aria-hidden="true"><i /><i /><i /></div>
  </div>
}

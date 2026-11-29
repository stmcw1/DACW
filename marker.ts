/** `.dacw-workspace` 标记的唯一定义源。 */

/** `.dacw-workspace` 标记文件的合法 managedBy 值（与 plugin 写入侧保持一致；兼容 0.1 旧包名）。 */
export const WORKSPACE_MARKER_MANAGED_BY = '@stmcw1/dacw';
export const LEGACY_WORKSPACE_MARKER_MANAGED_BY = '@local/dacw';

/** 校验 `.dacw-workspace` 标记内容（managedBy 匹配）——仅凭文件名会被绕过；纯函数，唯一事实源。 */
export function isValidWorkspaceMarker(content: unknown): boolean {
    if (typeof content !== 'string' || content.trim() === '') return false;
    try {
        const parsed = JSON.parse(content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
        const managedBy = (parsed as Record<string, unknown>).managedBy;
        return managedBy === WORKSPACE_MARKER_MANAGED_BY || managedBy === LEGACY_WORKSPACE_MARKER_MANAGED_BY;
    } catch {
        return false;
    }
}

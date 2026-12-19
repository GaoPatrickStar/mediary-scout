/**
 * CN-02 HUB SSO login copy: maps the callback's `?hub_error=<CODE>` to user-facing text.
 * Per frozen contract §6.1 only HUB_AUTH_FAILED / HUB_UNAVAILABLE / HUB_MEMBER_DISABLED
 * need distinct messages; everything else (incl. HUB_STATE_INVALID) falls back to the
 * generic "HUB 登录失败，请重试。".
 */
export function hubLoginErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  switch (code) {
    case "HUB_MEMBER_DISABLED":
      return "你的 HUB 账号已被停用，请联系站主在 HUB 中恢复后再登录。";
    case "HUB_UNAVAILABLE":
      return "HUB 登录服务暂时不可用，请稍后重试。";
    case "HUB_AUTH_FAILED":
    default:
      return "HUB 登录失败，请重试。";
  }
}

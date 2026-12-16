/**
 * adapters/tim/endpoints.ts —— 腾讯云 IM REST 的 host 与全部接口路径（唯一出处）。
 *
 * 纪律：cloud/im 内任何模块都不得再手写 console.tim.qq.com 或 /v4/... 路径；
 * 新增腾讯云接口时只在此登记，方便审计与替换上游。
 */
export const IM_CONSOLE_HOST = 'console.tim.qq.com';

/** 群事件（入群/退群），成员同步与唤醒判定用。 */
export const GROUP_EVENT_PATH = '/v4/group_open_http_svc/get_group_event';
/** 群消息（只读拉取 / 存档第一层）。 */
export const GROUP_MSG_PATH = '/v4/group_open_http_svc/group_msg_get_simple';

export const PATH_ACCOUNT_IMPORT = '/v4/im_open_login_svc/account_import';
export const PATH_CREATE_GROUP = '/v4/group_open_http_svc/create_group';
export const PATH_ADD_MEMBER = '/v4/group_open_http_svc/add_group_member';
export const PATH_DELETE_MEMBER = '/v4/group_open_http_svc/delete_group_member';
export const PATH_GET_GROUP_INFO = '/v4/group_open_http_svc/get_group_info';
export const PATH_MODIFY_GROUP = '/v4/group_open_http_svc/modify_group_base_info';
export const PATH_SEND_GROUP_MSG = '/v4/group_open_http_svc/send_group_msg';

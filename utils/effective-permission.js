import { Permission, RolePermission, TeamPermission, User } from '../models/index.js';

export const hasEffectivePermission = async (user, permissionSlug) => {
  if (!user) return false;
  if (user.role === 'super_admin' || user.role_id?.name === 'super_admin') return true;

  const permission = await Permission.findOne({ slug: permissionSlug }).select('_id').lean();
  if (!permission) return false;

  const userId = user.id || user._id;
  const storedUser = userId
    ? await User.findById(userId).select('role_id team_id').populate('role_id', 'name').lean()
    : null;
  const roleName = user.role || user.role_id?.name || storedUser?.role_id?.name;
  const teamId = user.team_id || storedUser?.team_id;

  if (roleName === 'agent') {
    if (!teamId) return false;
    return Boolean(await TeamPermission.exists({ team_id: teamId, permission_id: permission._id }));
  }

  const roleId = user.role_id?._id || user.role_id || storedUser?.role_id?._id;
  if (!roleId) return false;
  return Boolean(await RolePermission.exists({ role_id: roleId, permission_id: permission._id }));
};

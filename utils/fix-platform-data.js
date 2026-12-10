import Template from '../models/template.model.js';
import Campaign from '../models/campaign.model.js';
import Sequence from '../models/sequence.model.js';
import Message from '../models/message.model.js';
import AutomationFlow from '../models/automation-flow.model.js';
import SocialMediaPost from '../models/social-media-post.model.js';
import MessageBot from '../models/message-bot.model.js';
import ProcessedSocialComment from '../models/processed-social-comment.model.js';
import Webhook from '../models/webhook.model.js';
import SocialAutomation from '../models/social-automation.model.js';
import { Permission, Role, RolePermission } from '../models/index.js';

export const ensureSupervisorLivePermission = async () => {
  const permission = await Permission.findOneAndUpdate(
    { slug: 'view.supervisor_live' },
    {
      $set: {
        name: 'View Supervisor Live',
        description: 'View the real-time supervisor conversation dashboard'
      }
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  );

  const roles = await Role.find({ name: { $in: ['user', 'admin', 'super_admin'] }, deleted_at: null }).select('_id').lean();
  if (roles.length) {
    await RolePermission.bulkWrite(roles.map((role) => ({
      updateOne: {
        filter: { role_id: role._id, permission_id: permission._id },
        update: { $setOnInsert: { role_id: role._id, permission_id: permission._id } },
        upsert: true
      }
    })));
  }

  return permission;
};

export const ensureSupervisorConversationPermissions = async () => {
  const definitions = [
    {
      slug: 'reply_all.conversations',
      name: 'Reply to all conversations',
      description: 'Reply to open conversations assigned to another agent or currently unassigned'
    },
    {
      slug: 'transfer_any.conversations',
      name: 'Reassign any conversation',
      description: 'Transfer conversations assigned to another agent to an agent or department'
    }
  ];
  const permissions = [];
  for (const definition of definitions) {
    permissions.push(await Permission.findOneAndUpdate(
      { slug: definition.slug },
      { $set: definition },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ));
  }

  const roles = await Role.find({ name: { $in: ['user', 'admin', 'super_admin'] }, deleted_at: null }).select('_id').lean();
  if (roles.length) {
    await RolePermission.bulkWrite(roles.flatMap((role) => permissions.map((permission) => ({
      updateOne: {
        filter: { role_id: role._id, permission_id: permission._id },
        update: { $setOnInsert: { role_id: role._id, permission_id: permission._id } },
        upsert: true
      }
    }))));
  }

  return permissions;
};

export async function fixPlatformData() {
  try {
    console.log('Starting platform data fix...');

    const models = [
      { name: 'Template', model: Template },
      { name: 'Campaign', model: Campaign },
      { name: 'Sequence', model: Sequence },
      { name: 'Message', model: Message },
      { name: 'AutomationFlow', model: AutomationFlow },
      { name: 'MessageBot', model: MessageBot },
      { name: 'Webhook', model: Webhook }
    ];

    for (const { name, model } of models) {
      try {
        const result = await model.updateMany(
          { platform: { $exists: false } },
          { $set: { platform: 'whatsapp' } }
        );
        if (result.modifiedCount > 0) {
          console.log(`Updated ${result.modifiedCount} documents in ${name} collection to set platform to 'whatsapp'.`);
        }
      } catch (err) {
        console.error(`Error updating ${name}:`, err.message);
      }
    }

    await ensureSupervisorLivePermission();
    await ensureSupervisorConversationPermissions();

    console.log('Platform data fix completed.');
  } catch (error) {
    console.error('Error fixing platform data:', error);
  }
}

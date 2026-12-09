/**
 * Hand-maintained rules that turn NinjaOne's OpenAPI operations into tools.
 *
 * NinjaOne's own tags ("system", "management") and many operationIds
 * ("create_1", "getAll", "move") are too vague to hang permissions on, so tool
 * names, categories and access classes are decided here. Everything in this
 * file is reviewed by a human; the generator fails if a rule goes stale.
 */
import type { Access } from '../src/types.ts';

/** First matching pattern wins. Tested against the API path. */
export const CATEGORY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/v2\/policies(\/|$)/, 'policies'],
  [/^\/v2\/(noderole|roles)(\/|$)/, 'policies'],
  // Custom fields regularly hold secrets (recovery keys, local admin passwords),
  // so every way of reading or writing them lives in one category.
  [/custom-fields/, 'custom-fields'],
  [/^\/v2\/tab(\/|$)/, 'custom-fields'],
  [/^\/v2\/queries\//, 'queries'],
  [/^\/v2\/ticketing\//, 'ticketing'],
  [/^\/v2\/billing\//, 'billing'],
  [/^\/v2\/(knowledgebase|attachments)\//, 'knowledge-base'],
  [/^\/v2\/organization\/(archive|restore|checklists?|documents?)(\/|$)/, 'documentation'],
  [/^\/v2\/organization\/\{organizationId\}\//, 'documentation'],
  [/^\/v2\/(document-templates|checklist)(\/|$)/, 'documentation'],
  [/^\/v2\/backup\//, 'backup'],
  [/\/backup\/usage$/, 'backup'],
  [/^\/v2\/automation\/scripts$/, 'scripting'],
  [/^\/v2\/device\/\{id\}\/(script|scripting)\//, 'scripting'],
  [/^\/v2\/alerts?(\/|$)/, 'alerts'],
  [/^\/v2\/(activities|jobs|tasks)$/, 'activities'],
  [/^\/v2\/(user\/|users$|contacts?(\/|$))/, 'users'],
  [/\/end-users$/, 'users'],
  [/^\/v2\/(tag|itam|software-license|related-items|staged-device)(\/|$)/, 'assets'],
  [/^\/v2\/vulnerability\//, 'vulnerability'],
  [/^\/v2\/webhook$/, 'webhooks'],
  [/^\/v2\/(device|devices|devices-detailed|group|groups)(\/|$)/, 'devices'],
  [/^\/v2\/(organization|organizations|organizations-detailed|locations)(\/|$)/, 'organizations'],
  [/^\/v2\/(notification-channels|software-products)(\/|$)/, 'system'],
];

export const CATEGORY_DESCRIPTIONS: Record<string, string> = {
  activities: 'Activity log, running jobs and scheduled tasks across the account.',
  alerts: 'Active alerts (triggered conditions) and resetting them.',
  assets: 'IT asset management: asset tags, relationships, software licenses, related items, unmanaged and staged devices.',
  backup: 'Backup jobs, usage, integrity checks and bandwidth throttling.',
  billing: 'PSA billing: accounts, agreements, invoices, products and ticket products.',
  'custom-fields': 'Custom field definitions and values on devices, organizations, locations and end users, plus custom tabs. Often holds secrets.',
  devices: 'Devices and their inventory, patches, services, maintenance, ownership, approval and reboot; device groups.',
  documentation: 'Organization documents, document templates and checklists.',
  'knowledge-base': 'Knowledge base articles, folders and attachments.',
  organizations: 'Organizations, locations, policy mappings and agent installers.',
  policies: 'Policies, policy conditions and device (node) roles.',
  queries: 'Fleet-wide reports: hardware, software, patches, antivirus, health, logged-on users.',
  scripting: 'Automation script library and running scripts or built-in actions on a device.',
  system: 'Notification channels and the supported third-party software list.',
  ticketing: 'Tickets, comments, boards, forms, statuses and ticketing contacts.',
  users: 'Technicians, end users, contacts, user roles and their permissions.',
  vulnerability: 'Vulnerability scan groups and scan data uploads.',
  webhooks: 'The account-level API webhook.',
};

/**
 * Access class when it is not simply GET=read, DELETE=delete, otherwise write.
 * Operations whose path ends in /delete or mentions decommission are already
 * classed as delete by the generator.
 */
export const ACCESS_OVERRIDES: Record<string, Access> = {
  // A POST that only reads.
  getTicketsByBoard: 'read',

  // DELETE verbs that clear a state rather than destroy a record.
  resetAlert: 'write',
  cancelDeviceMaintenance: 'write',
  removeDeviceOwner: 'write',

  // POST verbs that destroy.
  removeTicketProducts: 'delete',

  // Things that happen on an endpoint.
  // Policy conditions can carry scripts to run (as SYSTEM) on every device under the policy.
  createCustomFieldsPolicyCondition: 'execute',
  createWindowsEventPolicyCondition: 'execute',
  runScriptOnDevice: 'execute',
  rebootDevices: 'execute',
  submitOSPatchApply: 'execute',
  submitOSPatchScan: 'execute',
  submitSoftwarePatchApply: 'execute',
  submitSoftwarePatchScan: 'execute',
  controlWindowsService: 'execute',
  setWindowsServiceConfiguration: 'execute',
  submitIntegrityCheckJob: 'execute',

  // Accounts, access control, enrolment and outbound integrations.
  createTechnician: 'admin',
  updateTechnician: 'admin',
  deleteTechnician: 'admin',
  createEndUser: 'admin',
  patchEndUser: 'admin',
  deleteEndUser: 'admin',
  patchEndUserDeviceAccess: 'admin',
  addUserRoleMembers: 'admin',
  removeUserRoleMembers: 'admin',
  setOrganizationPermissions: 'admin',
  nodeApprovalOperation: 'admin',
  getInstaller: 'admin',
  getInstallerForLocation: 'admin',
  configureWebhook: 'admin',
  disableWebhook: 'admin',
};

/**
 * Tool names for operations whose operationId does not make a good name.
 * Anything not listed is the operationId in snake_case (queries become
 * query_<report>, billing tools get a billing_ infix).
 */
export const NAME_OVERRIDES: Record<string, string> = {
  // devices
  search: 'search_devices',
  getDevicePendingFailedRejectedOSPatches: 'get_device_os_patches',
  getDevicePendingFailedRejectedSoftwarePatches: 'get_device_software_patches',
  getDeviceInstalledOSPatches: 'get_device_os_patch_installs',
  getDeviceInstalledSoftwarePatches: 'get_device_software_patch_installs',
  getDeviceServices: 'get_device_windows_services',
  controlWindowsService: 'control_device_windows_service',
  setWindowsServiceConfiguration: 'configure_device_windows_service',
  getDeviceLink: 'get_device_dashboard_url',
  getPolicyOverrides: 'get_device_policy_overrides',
  resetPolicyOverrides: 'reset_device_policy_overrides',
  rebootDevices: 'reboot_device',
  updateDeviceMaintenance: 'schedule_device_maintenance',
  submitOSPatchApply: 'apply_device_os_patches',
  submitOSPatchScan: 'scan_device_os_patches',
  submitSoftwarePatchApply: 'apply_device_software_patches',
  submitSoftwarePatchScan: 'scan_device_software_patches',
  nodeApprovalOperation: 'approve_or_reject_devices',
  getGroups: 'get_device_groups',
  getGroupDeviceIds: 'get_device_group_members',

  // scripting
  requestScriptingOptions: 'get_device_scripting_options',
  runScriptOnDevice: 'run_device_script',

  // organizations
  getInstaller: 'generate_installer',
  getInstallerForLocation: 'get_location_installer',
  createLocationForOrganization: 'create_organization_location',
  updateLocation: 'update_organization_location',
  updateNodeRolePolicyAssignmentForOrganization: 'update_organization_policy_mappings',

  // backup
  getLocationUsage: 'get_location_backup_usage',
  getOrganizationLocationUsage: 'get_organization_backup_usage',
  getIntegrityCheckJobs: 'get_backup_integrity_check_jobs',
  submitIntegrityCheckJob: 'create_backup_integrity_check_job',
  setBandwidthThrottleForDevice: 'set_device_backup_bandwidth_throttle',

  // policies
  getNodeRoles: 'get_node_roles',
  getNodeRoles_1: 'get_device_roles',

  // alerts
  resetAlertSetActivityData: 'reset_alert_with_activity_data',

  // custom fields
  getNodeCustomFields: 'get_device_custom_fields',
  getNodeCustomFields_1: 'get_organization_custom_fields',
  getNodeCustomFields_2: 'get_location_custom_fields',
  getNodeCustomFields_3: 'get_end_user_custom_fields',
  updateNodeAttributeValues: 'update_device_custom_fields',
  updateNodeAttributeValues_1: 'update_organization_custom_fields',
  updateNodeAttributeValues_2: 'update_location_custom_fields',
  updateNodeAttributeValues_3: 'update_end_user_custom_fields',
  getDeviceGlobalCustomFields: 'get_device_custom_field_definitions',
  getAllNodeAttributes: 'get_custom_field_definitions',
  createNodeAttribute: 'create_custom_field_definition',
  getNodeAttributeByFieldName: 'get_custom_field_definition',
  updateNodeAttributeByFieldName: 'update_custom_field_definition',
  deleteNodeAttributeByFieldName: 'delete_custom_field_definition',
  bulkCreateNodeAttributes: 'bulk_create_custom_field_definitions',
  bulkUpdateNodeAttributes: 'bulk_update_custom_field_definitions',
  bulkDeleteNodeAttributes: 'bulk_delete_custom_field_definitions',
  getNodeAttributeSignedUrls: 'get_custom_field_signed_urls',
  getCustomFieldsReport: 'query_custom_fields',
  getCustomFieldsDetailedReport: 'query_custom_fields_detailed',
  getScopedCustomFieldsReport: 'query_scoped_custom_fields',
  getScopedCustomFieldsDetailedReport: 'query_scoped_custom_fields_detailed',
  updateCustomTabsDisplay: 'update_role_custom_tab_visibility',
  getTabHierarchyForEndUser: 'get_custom_tab_for_end_user',
  getTabHierarchyForOrganization: 'get_custom_tab_for_organization',
  getTabHierarchyForRole: 'get_custom_tab_for_role',
  getTabSummaryForEndUser: 'get_end_user_custom_tabs',
  getTabSummaryForGlobal: 'get_global_custom_tabs',
  getTabSummaryForOrganization: 'get_organization_custom_tabs',
  getTabSummaryForRole: 'get_role_custom_tabs',

  // users
  getEndUsers: 'get_organization_end_users',
  getEndUsers_1: 'get_end_users',
  patchEndUser: 'update_end_user',
  patchEndUserDeviceAccess: 'update_end_user_device_access',
  setOrganizationPermissions: 'set_user_role_organization_permissions',

  // ticketing
  create_2: 'create_ticket',
  update_2: 'update_ticket',
  getTicketById: 'get_ticket',
  createComment: 'create_ticket_comment',
  getTicketLogEntriesByTicketId: 'get_ticket_log_entries',
  getTicketsByBoard: 'get_ticket_board_tickets',
  getBoards: 'get_ticket_boards',
  getAllStatuses: 'get_ticket_statuses',
  getContacts_1: 'get_ticketing_contacts',
  getAllUserAndContacts: 'get_ticketing_users_and_contacts',

  // billing
  getAllAccounts: 'get_billing_accounts',
  getAccountById: 'get_billing_account',
  create_1: 'create_billing_agreement',
  update_1: 'update_billing_agreement',
  findAgreements: 'get_billing_agreements',
  findAgreementById: 'get_billing_agreement',
  deactivateAgreement: 'deactivate_billing_agreement',
  getByTicketId: 'get_billing_ticket_products',
  updatePsaProperties: 'update_billing_ticket_time_entry',

  // knowledge base
  move: 'move_knowledge_base_items',
  getClientKnowledgeBaseArticleById: 'get_knowledge_base_article',
  getClientKnowledgeBaseArticles: 'get_organization_knowledge_base_articles',
  getGlobalKnowledgeBaseArticleById: 'get_global_knowledge_base_article',
  getKnowledgeBaseFolderContent: 'get_knowledge_base_folder',
  getKnowledgeBaseFolderPathContent: 'get_knowledge_base_folder_by_path',
  uploadTempAttachments: 'upload_temp_attachments',

  // documentation
  getClientChecklists: 'get_organization_checklists',
  getClientChecklist: 'get_organization_checklist',
  deleteClientChecklist: 'delete_organization_checklist',
  deleteClientChecklists: 'delete_organization_checklists',
  getClientChecklistSignedUrls: 'get_organization_checklist_signed_urls',
  promoteClientChecklists: 'promote_organization_checklists_with_name',
  promoteClientChecklists_1: 'promote_organization_checklists',
  archiveClientDocument: 'archive_organization_document',
  archiveMultiPageClientDocuments: 'archive_organization_documents',
  restoreClientDocument: 'restore_organization_document',
  restoreMultiPageClientDocuments: 'restore_organization_documents',
  deleteClientDocument: 'delete_organization_document',
  getClientDocumentSignedUrls: 'get_organization_document_signed_urls',
  getClientDocumentsWithAttributeValues: 'get_all_organization_documents',
  getDocumentTemplatesWithAttributes: 'get_document_templates',

  // assets
  getTags: 'get_asset_tags',
  createTag: 'create_asset_tag',
  updateTag: 'update_asset_tag',
  deleteTag: 'delete_asset_tag',
  deleteTags: 'delete_asset_tags',
  mergeTags: 'merge_asset_tags',
  batchUpdateTags: 'batch_tag_assets',
  setTagsForAsset: 'set_asset_tags',
  getAllRelationshipTypes: 'get_asset_relationship_types',
  createRelationshipType: 'create_asset_relationship_type',
  getAllRelationships: 'get_asset_relationships',
  getEntityRelations: 'get_entity_asset_relationships',
  createAssetRelationship: 'create_asset_relationships',
  create: 'create_software_license',
  getById: 'get_software_license',
  update: 'update_software_license',
  delete: 'delete_software_license',
  getAll: 'get_software_licenses',
  upsert: 'upsert_software_license',
  getLicenseAssignments: 'get_software_license_assignments',
  updateLicenseAssignmentsLastUsage: 'update_software_license_last_usage',
  createRelatedItem: 'create_related_item_attachment',
  createRelatedItemForEntity: 'create_related_item',
  createRelatedItemForEntity_1: 'create_related_items',
  createSecureRelatedItemForEntity: 'create_secure_related_item',
  getRelatedItemsForHostEntity: 'get_related_items_for_entity',
  getRelatedItemsWithEntity: 'get_related_items_by_related_entity',
  getRelatedItemsWithEntityType: 'get_related_items_by_related_entity_type',
  getRelatedItemsWithHostEntityType: 'get_related_items_by_entity_type',
  decommissionUnmanagedDevicePublicApiList: 'decommission_unmanaged_devices',

  // vulnerability
  fetchAllScanGroups: 'get_vulnerability_scan_groups',
  fetchScanGroupById: 'get_vulnerability_scan_group',
  updateScanGroup: 'upload_vulnerability_scan_csv',

  // webhooks
  configureWebhook: 'configure_webhook',
  disableWebhook: 'disable_webhook',
};

/**
 * Extra search words. NinjaOne's names are not the words people use ("device"
 * for computer, "organization" for customer, "reboot" for restart), so these
 * let ninjaone_find_tools match everyday phrasing. They only affect search:
 * never what a tool does or who may call it.
 *
 * Every pattern that matches a tool's name contributes its words.
 */
export const KEYWORD_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // What the thing is called.
  [/device|node_role/, 'computer machine endpoint pc server workstation laptop host node'],
  [/organization/, 'customer client company tenant org organisation'],
  [/location/, 'site office branch'],
  [/patch/, 'update hotfix kb patching missing compliance'],
  [/os_patch/, 'windows update operating system'],
  [/software_patch/, 'third party application update'],
  [/software(?!_licen|_patch|_product)/, 'application app program installed'],
  [/software_product/, 'supported application vendor'],
  [/antivirus/, 'av virus malware defender security protection'],
  [/threat/, 'detection infection quarantine found'],
  [/ticket/, 'helpdesk support request case issue incident'],
  [/technician/, 'tech staff engineer admin'],
  [/end_user/, 'portal user'],
  [/contact/, 'person people'],
  [/billing/, 'psa finance'],
  [/invoice/, 'bill charge'],
  [/agreement/, 'contract'],
  [/knowledge_base/, 'kb article wiki howto guide'],
  [/document/, 'documentation docs runbook wiki record'],
  [/checklist/, 'procedure sop tasks steps'],
  [/custom_field/, 'attribute property metadata'],
  [/polic/, 'configuration profile settings rule'],
  [/alert/, 'alarm warning problem triggered firing'],
  [/activit/, 'audit log history event timeline happened'],
  [/backup/, 'restore protection'],
  [/volume|disk/, 'storage drive space free capacity full partition'],
  [/processor/, 'cpu core chip'],
  [/network_interface/, 'ip mac address adapter nic'],
  [/windows_service/, 'daemon spooler running'],
  [/script/, 'powershell command batch bash automation execute'],
  [/installer/, 'agent download msi setup deploy install link'],
  [/maintenance/, 'downtime window suppress snooze mode'],
  [/logged_on/, 'login logon signed current session'],
  [/group/, 'saved search filter collection'],
  [/user_role/, 'permission access'],
  [/^get_users$/, 'people accounts staff members everyone'],
  [/related_item/, 'link linked attachment association relation'],
  [/asset_relationship/, 'link linked dependency association relation'],
  [/custom_tab/, 'page layout section fields form'],
  [/licen/, 'licence license key seat usage'],
  [/raid/, 'array health'],
  [/webhook/, 'callback integration setup'],
  [/notification_channel/, 'email slack teams pagerduty sent destination'],
  [/vulnerab/, 'cve security'],
  [/asset_tag|tag_assets/, 'label'],
  [/job/, 'task running status failed'],
  [/scheduled_task/, 'job cron'],
  [/decommission/, 'remove delete retire offboard'],
  [/reboot/, 'restart power cycle'],
  [/geolocation/, 'located where gps map lost stolen'],
  [/dashboard_url/, 'open url console'],
  [/approve_or_reject/, 'pending new accept onboard'],
  [/computer_system/, 'hardware serial manufacturer model bios memory ram vendor inventory'],
  [/operating_system/, 'os windows version build edition'],
  [/device_health/, 'status offline online healthy'],
  [/^(get_devices|get_devices_detailed|search_devices)$/, 'offline online status inventory all'],
  [/owner/, 'assigned'],
  [/usage/, 'used consumption'],
  [/attachment/, 'file upload'],
  [/unmanaged_device|staged_device/, 'asset inventory'],

  // What is done to it.
  [/^create_/, 'add new make'],
  [/^update_/, 'edit change modify set'],
  [/^delete_/, 'remove'],
  [/^apply_/, 'install deploy pending'],
  [/^scan_/, 'check detect'],
  [/^control_/, 'start stop restart'],
  [/^configure_device_windows_service/, 'startup type disable enable'],
  [/^reset_alert/, 'clear dismiss acknowledge resolve'],
  [/^schedule_/, 'plan put'],
  [/^create_ticket_comment/, 'note reply respond'],
  [/^create_organization$/, 'onboard'],
  [/^get_ticket_board_tickets/, 'open queue search filter'],
  [/^get_ticket_log_entries/, 'history comments timeline'],
];

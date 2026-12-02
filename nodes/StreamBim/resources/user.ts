import type {
	IDataObject,
	IExecuteFunctions,
	INodeProperties,
	INodePropertyOptions,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import {
	streamBimJsonApiGetMany,
	streamBimJsonApiRequest,
	type StreamBimTokenCache,
} from '../../shared/GenericFunctions';
import {
	getFiltersQuery,
	filtersField,
	parseRawQueryJson,
	rawQueryEscapeHatch,
} from '../helpers/filters';
import {
	buildReturnAllAndLimit,
	getV8ListPagination,
} from '../helpers/pagination';
import {
	buildJsonApiBody,
	relationshipNull,
	relationshipRef,
	relationshipRefs,
} from '../helpers/jsonApiBody';
import { projectMemberUserIdFromMemberId } from '../../shared/streamBimProjectMembers';
import {
	getProjectIdString,
	parseJsonBody,
} from './_runHelpers';

const USER_RESOURCE = ['user'];

const LIST_OPERATIONS = [
	'getManyUsers',
	'getManyProjectUsers',
	'getManyProjectMembers',
	'getManyGroups',
];

const SSO_PROVIDER_OPTIONS: INodePropertyOptions[] = [
	{ name: 'Azure AD', value: 'AzureAD' },
	{ name: 'Google', value: 'Google' },
	{ name: 'Okta', value: 'Okta' },
];

export const userOperations: INodePropertyOptions[] = [
	{
		name: 'Invite User',
		value: 'inviteUser',
		description: 'Send a project invite by email (uses Project above). Toggle Advanced for raw JSON body.',
		action: 'Invite a user',
	},
	{
		name: 'Get',
		value: 'get',
		description: 'GET a global user by ID',
		action: 'Get user',
	},
	{
		name: 'Get Many Groups',
		value: 'getManyGroups',
		description: 'List groups for the project (discover group IDs for filters)',
		action: 'List groups',
	},
	{
		name: 'Get Many Project Members',
		value: 'getManyProjectMembers',
		description: 'List project members',
		action: 'List project members',
	},
	{
		name: 'Get Many Project Users',
		value: 'getManyProjectUsers',
		description: 'List users in the project (optional filter by group IDs)',
		action: 'List project users',
	},
	{
		name: 'Get Many Users (Global)',
		value: 'getManyUsers',
		description: 'List users in the global gateway (not project-scoped)',
		action: 'List global users',
	},
	{
		name: 'Create Group',
		value: 'createGroup',
		description: 'Create a project group (uses Project above). Returns the existing group if the name is already taken.',
		action: 'Create a group',
	},
	{
		name: 'Add Group Members',
		value: 'addGroupMembers',
		description: 'Add users (by email) to a project group; users already in the group are skipped',
		action: 'Add members to a group',
	},
	{
		name: 'Add Parent Groups',
		value: 'addParentGroups',
		description: 'Nest a group under one or more parent groups; existing parents are kept',
		action: 'Add parent groups to a group',
	},
	{
		name: 'Remove Parent Groups',
		value: 'removeParentGroups',
		description: 'Un-nest a group from one or more parent groups',
		action: 'Remove parent groups from a group',
	},
	{
		name: 'Delete Group',
		value: 'deleteGroup',
		description: 'Delete a project group by ID (it is first removed from any parent groups)',
		action: 'Delete a group',
	},
	{
		name: 'Deactivate Project Member',
		value: 'deactivateProjectMember',
		description:
			'Set a project member to inactive (PATCH privilege-level 0). Uses the Project field above.',
		action: 'Deactivate project member',
	},
];

export const userProperties: INodeProperties[] = [
	// ── Deactivate project member (privilege-level 0) ─────────────
	{
		displayName: 'Project Member Name or ID',
		name: 'projectMemberId',
		type: 'options',
		typeOptions: {
			loadOptionsDependsOn: ['projectId'],
			loadOptionsMethod: 'getProjectMembers',
		},
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['deactivateProjectMember'],
				deactivateUseRawJsonBody: [false],
			},
		},
		default: '',
		required: true,
		description:
			'Member to deactivate (inactive privilege level 0). Only members who are not already inactive are listed. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName: 'Advanced — Use Raw JSON Body',
		name: 'deactivateUseRawJsonBody',
		type: 'boolean',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['deactivateProjectMember'],
			},
		},
		default: false,
		description: 'Whether to ignore the member picker and PATCH a full JSON:API body to .../project-members/{ID}',
	},
	{
		displayName: 'JSON Body',
		name: 'deactivateBody',
		type: 'json',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['deactivateProjectMember'],
				deactivateUseRawJsonBody: [true],
			},
		},
		default:
			'{\n  "data": {\n    "type": "project-members",\n    "id": "PROJECT_ID-user@example.com",\n    "attributes": {\n      "privilege-level": 0,\n      "send-invitation": false\n    },\n    "relationships": {\n      "project": { "data": { "type": "projects", "id": "PROJECT_ID" } },\n      "user": { "data": { "type": "users", "id": "user@example.com" } },\n      "user-organization": { "data": null }\n    }\n  }\n}\n',
		description:
			'Full JSON:API payload for PATCH .../project-members/{projectMemberID}. Used only when the Advanced toggle is on.',
	},

	// ── Group management ───────────────────────────────────────────
	{
		displayName: 'Group Name',
		name: 'groupName',
		type: 'string',
		displayOptions: { show: { resource: USER_RESOURCE, operation: ['createGroup'] } },
		default: '',
		required: true,
		placeholder: '@Sprinkler',
		description: 'Display name of the new group',
	},
	{
		displayName: 'Organization',
		name: 'groupOrganization',
		type: 'string',
		displayOptions: { show: { resource: USER_RESOURCE, operation: ['createGroup'] } },
		default: '',
		description: 'Optional organization shown on the group',
	},
	{
		displayName: 'Description',
		name: 'groupDescription',
		type: 'string',
		displayOptions: { show: { resource: USER_RESOURCE, operation: ['createGroup'] } },
		default: '',
	},
	{
		displayName: 'Group Name or ID',
		name: 'groupId',
		type: 'options',
		typeOptions: {
			loadOptionsDependsOn: ['projectId'],
			loadOptionsMethod: 'getGroups',
		},
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['addGroupMembers', 'addParentGroups', 'removeParentGroups', 'deleteGroup'],
			},
		},
		default: '',
		required: true,
		description:
			'Target group. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName: 'Parent Group Names or IDs',
		name: 'parentGroupIds',
		type: 'multiOptions',
		typeOptions: {
			loadOptionsDependsOn: ['projectId'],
			loadOptionsMethod: 'getGroups',
		},
		displayOptions: {
			show: { resource: USER_RESOURCE, operation: ['addParentGroups', 'removeParentGroups'] },
		},
		default: [],
		required: true,
		description:
			'Parent groups to add or remove. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName: 'User Emails',
		name: 'groupMemberEmails',
		type: 'string',
		typeOptions: { rows: 4 },
		displayOptions: {
			show: { resource: USER_RESOURCE, operation: ['addGroupMembers'] },
		},
		default: '',
		required: true,
		placeholder: 'a@x.com, b@y.com',
		description: 'Email addresses (comma, semicolon or newline separated). Users must already be project members. Failures are reported per email in the output.',
	},

	// ── Get (global) ────────────────────────────────────────────────
	{
		displayName: 'User ID',
		name: 'userId',
		type: 'string',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['get'],
			},
		},
		default: '',
		required: true,
		description: 'User identifier (often the email address)',
	},

	// ── Invite User (form + raw-JSON escape hatch) ──────────────────
	{
		displayName: 'Email Address',
		name: 'inviteEmail',
		type: 'string',
		placeholder: 'name@company.com',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['inviteUser'],
				inviteUseRawJsonBody: [false],
			},
		},
		default: '',
		required: true,
		description:
			'Email address to invite. Uses the Project field above. Matches POST .../invites in the StreamBIM API.',
	},
	{
		displayName: 'SSO Providers',
		name: 'inviteSsoProviders',
		type: 'multiOptions',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['inviteUser'],
				inviteUseRawJsonBody: [false],
			},
		},
		default: [],
		options: SSO_PROVIDER_OPTIONS,
		description:
			'Restrict the invite to specific SSO providers. Leave empty to allow any sign-in method.',
	},
	{
		displayName: 'Other SSO Providers',
		name: 'inviteSsoProvidersOther',
		type: 'string',
		placeholder: 'CustomIdp1, CustomIdp2',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['inviteUser'],
				inviteUseRawJsonBody: [false],
			},
		},
		default: '',
		description:
			'Comma-separated additional SSO provider identifiers to append to the list above (free-text "Add other")',
	},
	{
		displayName: 'Advanced — Use Raw JSON Body',
		name: 'inviteUseRawJsonBody',
		type: 'boolean',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['inviteUser'],
			},
		},
		default: false,
		description:
			'Whether to ignore the form fields and POST a full JSON:API body to .../invites (advanced)',
	},
	{
		displayName: 'JSON Body',
		name: 'inviteBody',
		type: 'json',
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['inviteUser'],
				inviteUseRawJsonBody: [true],
			},
		},
		default:
			'{\n  "data": {\n    "type": "invites",\n    "attributes": {\n      "email": "user@example.com",\n      "sso-providers": []\n    },\n    "relationships": {\n      "project": {\n        "data": { "id": "PROJECT_ID", "type": "projects" }\n      }\n    }\n  }\n}\n',
		description:
			'Full JSON:API payload for POST .../invites. Used only when the Advanced toggle is on.',
	},

	// ── Get Many Project Users: extra typed filter ─────────────────
	{
		displayName: 'Filter Users by Group Names or IDs',
		name: 'projectUsersFilterGroupIds',
		type: 'multiOptions',
		typeOptions: {
			loadOptionsMethod: 'getGroups',
			loadOptionsDependsOn: ['projectId'],
		},
		displayOptions: {
			show: {
				resource: USER_RESOURCE,
				operation: ['getManyProjectUsers'],
			},
		},
		default: [],
		description:
			'Project groups to filter by (compiled to filter[groups]). Leave empty to list all project users. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},

	// ── Filters fixedCollections + raw-JSON escape hatches ─────────
	...filtersField({
		operations: ['getManyUsers', 'getManyProjectUsers', 'getManyProjectMembers'],
		resources: USER_RESOURCE,
		name: 'userListFilters',
		options: [
			{ name: 'email', displayName: 'Email contains', description: 'Filter by user email substring' },
			{ name: 'name', displayName: 'Name contains', description: 'Filter by user name substring' },
		],
		includeSort: true,
	}),
	...rawQueryEscapeHatch({
		operations: ['getManyUsers', 'getManyProjectUsers', 'getManyProjectMembers'],
		resources: USER_RESOURCE,
		toggleName: 'userListUseRawQueryJson',
		jsonName: 'userListRawQueryJson',
		description:
			'Whether to ignore the Filters above and send a raw JSON object as the query string for user list endpoints',
	}),

	...filtersField({
		operations: ['getManyGroups'],
		resources: USER_RESOURCE,
		name: 'groupsFilters',
		options: [
			{ name: 'name', displayName: 'Name contains', description: 'Filter groups by name substring' },
		],
		includeSort: true,
	}),
	...rawQueryEscapeHatch({
		operations: ['getManyGroups'],
		resources: USER_RESOURCE,
		toggleName: 'groupsUseRawQueryJson',
		jsonName: 'groupsRawQueryJson',
		description:
			'Whether to ignore the Filters above and send a raw JSON object as the query string for GET /groups',
	}),

	// ── Pagination (returnAll + limit) for all Get-Many ops ────────
	...buildReturnAllAndLimit({
		operations: LIST_OPERATIONS,
		resources: USER_RESOURCE,
	}),
];

/**
 * Reads the filters fixedCollection (+ sibling sort) or the raw-JSON escape
 * hatch, depending on the toggle state.
 */
function readListQs(
	ctx: IExecuteFunctions,
	i: number,
	toggleName: string,
	rawJsonName: string,
	filtersName: string,
): IDataObject {
	const useRaw = ctx.getNodeParameter(toggleName, i, false) as boolean;
	if (useRaw) {
		const raw = ctx.getNodeParameter(rawJsonName, i, '') as string;
		return parseRawQueryJson(ctx, raw, i);
	}
	return getFiltersQuery(ctx, filtersName, i, `${filtersName}Sort`);
}

function parseSsoProviders(
	ctx: IExecuteFunctions,
	i: number,
): string[] {
	const fromList = ctx.getNodeParameter('inviteSsoProviders', i, []) as string[];
	const otherRaw = ctx.getNodeParameter('inviteSsoProvidersOther', i, '') as string;
	const other = otherRaw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	const merged = [...(Array.isArray(fromList) ? fromList : []), ...other];
	// Dedupe but keep first occurrence order.
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const p of merged) {
		if (!p) continue;
		if (seen.has(p)) continue;
		seen.add(p);
		unique.push(p);
	}
	if (unique.some((p) => !p.trim())) {
		throw new NodeOperationError(ctx.getNode(), 'SSO providers cannot contain empty values', {
			itemIndex: i,
		});
	}
	return unique;
}

/** Split a free-text list of emails on comma/semicolon/whitespace; dedupe case-insensitively. */
export function parseEmailList(raw: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of raw.split(/[\s,;]+/)) {
		const e = part.trim();
		if (!e || seen.has(e.toLowerCase())) continue;
		seen.add(e.toLowerCase());
		out.push(e);
	}
	return out;
}

function relIds(data: IDataObject | undefined, rel: string): string[] {
	const refs = (((data?.relationships as IDataObject | undefined)?.[rel] as IDataObject | undefined)
		?.data as IDataObject[] | undefined) ?? [];
	return refs.map((r) => String(r.id));
}

/**
 * Add or remove `childId` in the parent's child-groups. StreamBIM ignores writes to a
 * group's own parent-groups, so nesting is only changed from the parent side. The full
 * current child list is sent back so existing children are kept. Returns whether it changed.
 */
async function setChildGroup(
	ctx: IExecuteFunctions,
	projectId: string,
	tokenCache: StreamBimTokenCache,
	parentId: string,
	childId: string,
	add: boolean,
): Promise<boolean> {
	const path = `/project-${projectId}/api/v1/v2/groups/${encodeURIComponent(parentId)}`;
	const current = (await streamBimJsonApiRequest.call(ctx, 'GET', path, tokenCache, undefined, {})) as IDataObject;
	const data = (current.data as IDataObject | undefined) ?? {};
	const children = relIds(data, 'child-groups');
	const has = children.includes(childId);
	if (has === add) return false;
	const next = add ? [...children, childId] : children.filter((id) => id !== childId);
	await streamBimJsonApiRequest.call(
		ctx,
		'PATCH',
		path,
		tokenCache,
		buildJsonApiBody({
			type: 'groups',
			id: parentId,
			attributes: (data.attributes as IDataObject | undefined) ?? {},
			relationships: {
				'child-groups': relationshipRefs(next.map((id) => ({ type: 'groups', id }))),
			},
		}),
		{},
	);
	return true;
}

async function findGroupByName(
	ctx: IExecuteFunctions,
	projectId: string,
	tokenCache: StreamBimTokenCache,
	name: string,
): Promise<IDataObject | undefined> {
	const res = (await streamBimJsonApiGetMany.call(
		ctx,
		`/project-${projectId}/api/v1/v2/groups`,
		tokenCache,
		{},
		{ mode: 'all', pageLimit: 500, pageSkip: 0, maxPages: 20 },
	)) as unknown;
	const rows = (Array.isArray(res) ? res : ((res as IDataObject)?.data as IDataObject[])) ?? [];
	return rows.find(
		(r) => String((r.attributes as IDataObject | undefined)?.name ?? '').toLowerCase() === name.toLowerCase(),
	);
}

export async function runUser(
	ctx: IExecuteFunctions,
	operation: string,
	i: number,
	tokenCache: StreamBimTokenCache,
): Promise<unknown> {
	if (operation === 'get') {
		const userId = encodeURIComponent(ctx.getNodeParameter('userId', i) as string);
		const response = await streamBimJsonApiRequest.call(
			ctx,
			'GET',
			`/mgw/api/v3/users/${userId}`,
			tokenCache,
			undefined,
			{},
		);
		return response;
	}

	if (operation === 'getManyUsers') {
		const qs = readListQs(
			ctx,
			i,
			'userListUseRawQueryJson',
			'userListRawQueryJson',
			'userListFilters',
		);
		const response = await streamBimJsonApiGetMany.call(
			ctx,
			'/mgw/api/v3/users',
			tokenCache,
			qs,
			getV8ListPagination(ctx, i),
		);
		return response;
	}

	const projectId = getProjectIdString(ctx, i);

	if (operation === 'getManyProjectUsers') {
		const qs = readListQs(
			ctx,
			i,
			'userListUseRawQueryJson',
			'userListRawQueryJson',
			'userListFilters',
		);
		const groupIds = ctx.getNodeParameter('projectUsersFilterGroupIds', i, []) as string[];
		if (Array.isArray(groupIds) && groupIds.length > 0) {
			qs['filter[groups]'] = JSON.stringify(groupIds.map((id) => String(id)));
		}
		const response = await streamBimJsonApiGetMany.call(
			ctx,
			`/project-${projectId}/api/v1/v2/users`,
			tokenCache,
			qs,
			getV8ListPagination(ctx, i),
		);
		return response;
	}

	if (operation === 'getManyProjectMembers') {
		const qs = readListQs(
			ctx,
			i,
			'userListUseRawQueryJson',
			'userListRawQueryJson',
			'userListFilters',
		);
		const response = await streamBimJsonApiGetMany.call(
			ctx,
			`/project-${projectId}/api/v1/v2/project-members`,
			tokenCache,
			qs,
			getV8ListPagination(ctx, i),
		);
		return response;
	}

	if (operation === 'deactivateProjectMember') {
		const useRaw = ctx.getNodeParameter('deactivateUseRawJsonBody', i, false) as boolean;
		let body: IDataObject;
		let projectMemberId: string;
		if (useRaw) {
			const raw = ctx.getNodeParameter('deactivateBody', i) as string;
			body = parseJsonBody(ctx, raw, i, 'Deactivate body');
			const data = body.data as IDataObject | undefined;
			projectMemberId = String(data?.id ?? '').trim();
			if (!projectMemberId) {
				throw new NodeOperationError(
					ctx.getNode(),
					'Deactivate body must include data.id (project member ID, e.g. PROJECT_ID-user@example.com)',
					{ itemIndex: i },
				);
			}
		} else {
			projectMemberId = String(ctx.getNodeParameter('projectMemberId', i, '') ?? '').trim();
			if (!projectMemberId) {
				throw new NodeOperationError(ctx.getNode(), 'Project member is required', {
					itemIndex: i,
				});
			}
			let userId: string;
			try {
				userId = projectMemberUserIdFromMemberId(projectId, projectMemberId);
			} catch (error) {
				throw new NodeOperationError(
					ctx.getNode(),
					error instanceof Error ? error.message : 'Invalid project member ID',
					{ itemIndex: i },
				);
			}
			body = buildJsonApiBody({
				type: 'project-members',
				id: projectMemberId,
				attributes: {
					'privilege-level': 0,
					'send-invitation': false,
				},
				relationships: {
					project: relationshipRef('projects', projectId),
					user: relationshipRef('users', userId),
					'user-organization': relationshipNull(),
				},
			});
		}
		return streamBimJsonApiRequest.call(
			ctx,
			'PATCH',
			`/project-${projectId}/api/v1/v2/project-members/${encodeURIComponent(projectMemberId)}`,
			tokenCache,
			body,
			{},
		);
	}

	if (operation === 'createGroup') {
		const name = String(ctx.getNodeParameter('groupName', i, '') ?? '').trim();
		if (!name) {
			throw new NodeOperationError(ctx.getNode(), 'Group name is required', { itemIndex: i });
		}
		const existing = await findGroupByName(ctx, projectId, tokenCache, name);
		if (existing) return { ...existing, alreadyExisted: true };
		const attributes: IDataObject = { name };
		const org = String(ctx.getNodeParameter('groupOrganization', i, '') ?? '').trim();
		const description = String(ctx.getNodeParameter('groupDescription', i, '') ?? '').trim();
		if (org) attributes.organization = org;
		if (description) attributes.description = description;
		return streamBimJsonApiRequest.call(
			ctx,
			'POST',
			`/project-${projectId}/api/v1/v2/groups`,
			tokenCache,
			buildJsonApiBody({ type: 'groups', attributes }),
			{},
		);
	}

	if (operation === 'deleteGroup') {
		const groupId = String(ctx.getNodeParameter('groupId', i, '') ?? '').trim();
		if (!groupId) {
			throw new NodeOperationError(ctx.getNode(), 'Group is required', { itemIndex: i });
		}
		// StreamBIM refuses to delete a group that is still nested under a parent.
		const groupDoc = (await streamBimJsonApiRequest.call(
			ctx,
			'GET',
			`/project-${projectId}/api/v1/v2/groups/${encodeURIComponent(groupId)}`,
			tokenCache,
			undefined,
			{},
		)) as IDataObject;
		for (const parentId of relIds(groupDoc.data as IDataObject | undefined, 'parent-groups')) {
			await setChildGroup(ctx, projectId, tokenCache, parentId, groupId, false);
		}
		await streamBimJsonApiRequest.call(
			ctx,
			'DELETE',
			`/project-${projectId}/api/v1/v2/groups/${encodeURIComponent(groupId)}`,
			tokenCache,
			undefined,
			{},
		);
		return { deleted: true, groupId };
	}

	if (operation === 'addParentGroups' || operation === 'removeParentGroups') {
		const groupId = String(ctx.getNodeParameter('groupId', i, '') ?? '').trim();
		const rawParents = ctx.getNodeParameter('parentGroupIds', i, []) as string[] | string;
		const parents = (Array.isArray(rawParents) ? rawParents : String(rawParents).split(','))
			.map((id) => String(id).trim())
			.filter(Boolean);
		if (!groupId || parents.length === 0) {
			throw new NodeOperationError(ctx.getNode(), 'Group and at least one parent group are required', {
				itemIndex: i,
			});
		}
		if (parents.includes(groupId)) {
			throw new NodeOperationError(ctx.getNode(), 'A group cannot be its own parent', { itemIndex: i });
		}
		const add = operation === 'addParentGroups';
		const results: IDataObject[] = [];
		for (const parentId of parents) {
			const changed = await setChildGroup(ctx, projectId, tokenCache, parentId, groupId, add);
			results.push({
				parentId,
				status: changed ? (add ? 'added' : 'removed') : add ? 'already-parent' : 'not-a-parent',
			});
		}
		return { groupId, results };
	}

	if (operation === 'addGroupMembers') {
		const groupId = String(ctx.getNodeParameter('groupId', i, '') ?? '').trim();
		if (!groupId) {
			throw new NodeOperationError(ctx.getNode(), 'Group is required', { itemIndex: i });
		}
		const emails = parseEmailList(String(ctx.getNodeParameter('groupMemberEmails', i, '') ?? ''));
		if (emails.length === 0) {
			throw new NodeOperationError(ctx.getNode(), 'At least one email is required', { itemIndex: i });
		}
		const base = `/project-${projectId}/api/v1/v2`;
		const groupDoc = (await streamBimJsonApiRequest.call(
			ctx,
			'GET',
			`${base}/groups/${encodeURIComponent(groupId)}`,
			tokenCache,
			undefined,
			{},
		)) as IDataObject;
		const memberRefs =
			((((groupDoc.data as IDataObject | undefined)?.relationships as IDataObject | undefined)?.[
				'group-members'
			] as IDataObject | undefined)?.data as IDataObject[] | undefined) ?? [];
		const byEmail = new Map<string, string>();
		for (const ref of memberRefs) {
			const memberDoc = (await streamBimJsonApiRequest.call(
				ctx,
				'GET',
				`${base}/group-members/${encodeURIComponent(String(ref.id))}`,
				tokenCache,
				undefined,
				{},
			)) as IDataObject;
			const row = (memberDoc.data as IDataObject | undefined) ?? {};
			const rel = ((row.relationships as IDataObject | undefined)?.user as IDataObject | undefined)
				?.data as IDataObject | undefined;
			const email = String(
				(row.attributes as IDataObject | undefined)?.email ?? rel?.id ?? '',
			).toLowerCase();
			if (email) byEmail.set(email, String(row.id ?? ref.id));
		}
		const results: IDataObject[] = [];
		for (const email of emails) {
			if (byEmail.has(email.toLowerCase())) {
				results.push({ email, status: 'already-member' });
				continue;
			}
			try {
				await streamBimJsonApiRequest.call(
					ctx,
					'POST',
					`${base}/group-members`,
					tokenCache,
					buildJsonApiBody({
						type: 'group-members',
						relationships: {
							group: relationshipRef('groups', groupId),
							user: relationshipRef('users', email),
						},
					}),
					{},
				);
				results.push({ email, status: 'added' });
			} catch (error) {
				// One bad address (e.g. not a project member) must not abort the rest of the batch.
				results.push({
					email,
					status: 'error',
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return { groupId, results };
	}

	if (operation === 'inviteUser') {
		const useRaw = ctx.getNodeParameter('inviteUseRawJsonBody', i, false) as boolean;
		let body: IDataObject;
		if (useRaw) {
			const raw = ctx.getNodeParameter('inviteBody', i) as string;
			body = parseJsonBody(ctx, raw, i, 'Invite body');
		} else {
			const email = (ctx.getNodeParameter('inviteEmail', i, '') as string).trim();
			if (!email) {
				throw new NodeOperationError(ctx.getNode(), 'Email address is required', {
					itemIndex: i,
				});
			}
			const ssoProviders = parseSsoProviders(ctx, i);
			body = buildJsonApiBody({
				type: 'invites',
				attributes: {
					email,
					'sso-providers': ssoProviders,
				},
				relationships: {
					project: relationshipRef('projects', projectId),
				},
			});
		}
		return streamBimJsonApiRequest.call(
			ctx,
			'POST',
			`/project-${projectId}/api/v1/v2/invites`,
			tokenCache,
			body,
			{},
		);
	}

	if (operation === 'getManyGroups') {
		const qs = readListQs(
			ctx,
			i,
			'groupsUseRawQueryJson',
			'groupsRawQueryJson',
			'groupsFilters',
		);
		const response = await streamBimJsonApiGetMany.call(
			ctx,
			`/project-${projectId}/api/v1/v2/groups`,
			tokenCache,
			qs,
			getV8ListPagination(ctx, i),
		);
		return response;
	}

	throw new NodeOperationError(ctx.getNode(), `Unknown user operation: ${operation}`);
}

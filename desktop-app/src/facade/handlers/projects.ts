import type { BuildStore, Project } from '../../store/buildStore';
import type { FacadeRequest, Handler } from '../types';
import { conversationPage } from './conversations';
import { bodyOf, cursorOf, isString, json, pageSizeOf, param, refuse, success } from './replies';

/** The proxy's name rule (ProjectService.validateName). */
export const MAX_PROJECT_NAME = 100;

/** A project as the proxy serializes it. */
export function projectOf(project: Project) {
  return { projectId: project.id, name: project.name, createdAt: project.createdAt, updatedAt: project.updatedAt, space: 'build' };
}

/** The trimmed name, or the refusal the proxy sends. */
function validName(value: unknown): { name: string } | { refusal: Response } {
  if (!isString(value)) return { refusal: refuse(400, 'INVALID_REQUEST_FORMAT') };
  const name = value.trim();
  if (!name) return { refusal: refuse(400, 'PROJECT_NAME_BLANK') };
  if (name.length > MAX_PROJECT_NAME) return { refusal: refuse(400, 'PROJECT_NAME_TOO_LONG', { max: String(MAX_PROJECT_NAME) }) };
  return { name };
}

/**
 * The Build page's project routes (UA-450). A project here is in the build space, always: the
 * chat space's projects are the server's (design rule 8).
 */
export function projectHandlers(store: BuildStore): Record<string, Handler> {
  const projectId = (request: FacadeRequest, params: Record<string, string>) => param(request, params, 'projectId');

  return {
    /** GET /projects?space=build: every project, most recently updated first. */
    'projects.list': async (request) => json({ projects: store.projects(request.partition).map(projectOf) }),

    /** GET /projects/conversations?projectId=&pageSize&lastEvaluatedKey&space=build */
    'projects.listConversations': async (request, params) => {
      const id = projectId(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'projectId' });
      const page = store.listProjectConversations(request.partition, id, { pageSize: pageSizeOf(request, 50), cursor: cursorOf(request) });
      return json(conversationPage(store, request.partition, page));
    },

    /** POST /project {name, space}: the space must be build. */
    'projects.create': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (body.space !== 'build') return refuse(400, 'SPACE_INVALID', { space: isString(body.space) ? body.space : String(body.space ?? '') });
      const checked = validName(body.name);
      if ('refusal' in checked) return checked.refusal;
      return json(projectOf(store.createProject(request.partition, checked.name)));
    },

    /** POST /project/rename?projectId= {name} */
    'projects.rename': async (request, params) => {
      const id = projectId(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'projectId' });
      const body = await bodyOf(request);
      const checked = validName(body?.name);
      if ('refusal' in checked) return checked.refusal;
      if (!store.renameProject(request.partition, id, checked.name)) return refuse(404, 'PROJECT_NOT_FOUND');
      return success();
    },

    /** DELETE /project?projectId=: its conversations stay and leave the project. */
    'projects.delete': async (request, params) => {
      const id = projectId(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'projectId' });
      if (!store.deleteProject(request.partition, id)) return refuse(404, 'PROJECT_NOT_FOUND');
      return success();
    },

    /** POST /conversation/assign-project?conversationId=&projectId= */
    'projects.assign': async (request, params) => {
      const conversationId = param(request, params, 'conversationId');
      const id = projectId(request, params);
      if (!conversationId || !id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId, projectId' });
      if (!store.conversation(request.partition, conversationId)) return refuse(403, 'FORBIDDEN');
      if (!store.project(request.partition, id)) return refuse(404, 'PROJECT_NOT_FOUND');
      store.updateConversation(request.partition, conversationId, { projectId: id });
      return success();
    },

    /** POST /conversation/unassign-project?conversationId= */
    'projects.unassign': async (request, params) => {
      const conversationId = param(request, params, 'conversationId');
      if (!conversationId) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (!store.conversation(request.partition, conversationId)) return refuse(403, 'FORBIDDEN');
      store.updateConversation(request.partition, conversationId, { projectId: null });
      return success();
    },
  };
}

import { ActionCheckSource, AdminForthPlugin, Filters, encodeRecordId, interpretResource } from "adminforth";
import type { IAdminForth, IHttpServer, AdminForthResourcePages, AdminForthResourceColumn, AdminForthDataTypes, AdminForthResource, AdminUser } from "adminforth";
import type { PluginOptions } from './types.js';
import { z } from "zod";

type ResourceHooks = NonNullable<AdminForthResource['hooks']>;
// core fills every hook list of a resource with an array before plugins modify the resource config
type FilledResourceHooks = { [K in keyof ResourceHooks]-?: Required<NonNullable<ResourceHooks[K]>> };

const getJunctionRecordsBodySchema = z.object({
  recordId: z.union([z.string(), z.number()]).nullish(),
}).strict();

export default class ManyToManyPlugin extends AdminForthPlugin {
  options: PluginOptions;
  private junctionResource!: AdminForthResource;
  private linkedColumnNameInJunctionResource!: string;
  private resourceColumnNameInJunctionResource!: string;

  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
  }

  private getJunctionRecords(recordId: any) {
    return this.adminforth.resource(this.junctionResource.resourceId).list([Filters.EQ(this.resourceColumnNameInJunctionResource, recordId)]);
  }

  /**
   * Junction rows follow the record the user saves, so they are written as system writes on the
   * user's behalf: the junction resource hooks run, its permissions are not checked.
   */
  private junctionWriter(adminUser: AdminUser, record?: any) {
    return this.adminforth.resource(this.junctionResource.resourceId).asSystem({ adminUser, record });
  }

  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);

    for(const resource of this.adminforth.config.resources) {
      let wasLinkedResourceFound = false;
      let wasCurrentResourceFound = false;
      for(const column of resource.columns) {
        if ( column.foreignResource?.resourceId === this.options.linkedResourceId ) {
          wasLinkedResourceFound = true;
        } else if ( column.foreignResource?.resourceId === resourceConfig.resourceId ) {
          wasCurrentResourceFound = true;
        } 
      }
      if ( wasLinkedResourceFound && wasCurrentResourceFound ) {
        this.junctionResource = resource;
        break;
      }
    }
    if (!this.junctionResource) {
      throw new Error(
        `Junction resource not found for many-to-many relation between ${resourceConfig.resourceId} and ${this.options.linkedResourceId}. ` +
        `Checked resources: ${this.adminforth.config.resources.map(r => r.resourceId).join(", ")}`
      );
    }
    const linkedColumnName = this.junctionResource.columns.find(c => c.foreignResource?.resourceId === this.options.linkedResourceId)?.name;
    const resourceColumnName = this.junctionResource.columns.find(c => c.foreignResource?.resourceId === resourceConfig.resourceId)?.name;

    if (!linkedColumnName || !resourceColumnName) {
      throw new Error(`Junction resource is missing foreign key columns for relation ${resourceConfig.resourceId} <-> ${this.options.linkedResourceId}`);
    }
    this.linkedColumnNameInJunctionResource = linkedColumnName;
    this.resourceColumnNameInJunctionResource = resourceColumnName;

    const resourcePrimaryKeyColumnName = resourceConfig.columns.find(c => c.primaryKey)!.name;

    const pluginFrontendOptions = {
      pluginInstanceId: this.pluginInstanceId,
      resourceId: resourceConfig.resourceId,
      linkedResourceId: this.options.linkedResourceId,
      junctionResourceId: this.junctionResource.resourceId,
      linkedColumnName: this.linkedColumnNameInJunctionResource,
      resourcePrimaryKeyColumnName,
    }

    const virtualColumn: AdminForthResourceColumn = {
      virtual: true,
      name: `many2many_${this.pluginInstanceId}`,
      components: {
        edit: {
          file: this.componentPath('ManyToManyInput.vue'),
          meta: pluginFrontendOptions,
        },
        create: {
          file: this.componentPath('ManyToManyInput.vue'),
          meta: pluginFrontendOptions,
        },
        show: {
          file: this.componentPath('ManyToManyShow.vue'),
          meta: pluginFrontendOptions,
        },
      },
      showIn: {
        create: true,
        edit: true,
        list: false,
        show: true,
        filter: false,
      },
      required: {
        create: false,
        edit: false
      },
      label: this.options.labelForColumn || this.options.linkedResourceId,
      showIf: this.options.showIf,
    };
    resourceConfig.columns.push(virtualColumn);

    const hooks = resourceConfig.hooks as FilledResourceHooks;

    // ** HOOKS FOR SHOW AND EDIT **//

    hooks.show.afterDatasourceResponse.push(async ({ response }: { response: any[] }) => {
      for (const record of response) {
        const junctionRecords = await this.getJunctionRecords(record[resourcePrimaryKeyColumnName]?.pk ?? record[resourcePrimaryKeyColumnName]);
        record[virtualColumn.name] = junctionRecords.map(jr => jr[this.linkedColumnNameInJunctionResource]);
      }
      return { ok: true };
    });

    // ** HOOKS FOR CREATE **//

    hooks.create.afterSave.push(async ({ recordId, recordWithVirtualColumns, adminUser }) => {
      if ( recordWithVirtualColumns[`many2many_${this.pluginInstanceId}`] ) {
        for(const linkedId of new Set(recordWithVirtualColumns[`many2many_${this.pluginInstanceId}`])) {
          const { error } = await this.junctionWriter(adminUser).create({
            [this.resourceColumnNameInJunctionResource]: recordId,
            [this.linkedColumnNameInJunctionResource]: linkedId,
          });
          if (error) {
            return { ok: false, error };
          }
        }
      }
      return { ok: true };
    });

    // ** HOOKS FOR EDIT **//

    hooks.edit.beforeSave.push(async ({recordId, updates, adminUser }: { recordId: any, updates: any, adminUser: any }) => {
      if ( updates[`many2many_${this.pluginInstanceId}`] ) {
        const existingJunctionRecords = await this.getJunctionRecords(recordId);
        const updatedLinkedIds = updates[`many2many_${this.pluginInstanceId}`];
        for(const jr of existingJunctionRecords) {
          const linkedId = jr[this.linkedColumnNameInJunctionResource];
          if ( !updatedLinkedIds.map(String).includes(String(linkedId)) ) {
            await this.junctionWriter(adminUser, jr).delete(encodeRecordId(this.junctionResource, jr));
          }
        }
        for(const linkedId of new Set(updatedLinkedIds)) {
          const alreadyExists = existingJunctionRecords.find(jr => String(jr[this.linkedColumnNameInJunctionResource]) === String(linkedId));
          if ( !alreadyExists ) {
            const { error } = await this.junctionWriter(adminUser).create({
              [this.resourceColumnNameInJunctionResource]: recordId,
              [this.linkedColumnNameInJunctionResource]: linkedId,
            });
            if (error) {
              return { ok: false, error };
            }
          }
        }
      }
      return { ok: true };
    });

    // ** HOOKS FOR DELETE **//
    if (!this.options.dontDeleteJunctionRecords) {
      hooks.delete.beforeSave.push(async ({ recordId, record, adminUser }: { recordId: any, record: any, adminUser: any }) => {
        if (recordId === undefined || recordId === null || recordId === '') {
          return { ok: true };
        }
        const existingJunctionRecords = await this.getJunctionRecords(recordId);
        for(const jr of existingJunctionRecords) {
          await this.junctionWriter(adminUser, jr).delete(encodeRecordId(this.junctionResource, jr));
        }
        return { ok: true };
      });
      const linkedResource = this.adminforth.config.resources.find(r => r.resourceId === this.options.linkedResourceId);
      if (!linkedResource) {
        throw new Error(`Linked resource not found: ${this.options.linkedResourceId}`);
      }
      (linkedResource.hooks as FilledResourceHooks).delete.beforeSave.push(async ({ recordId, record, adminUser }: { recordId: any, record: any, adminUser: any }) => {
        if (recordId === undefined || recordId === null || recordId === '') {
          return { ok: true };
        }
        const existingJunctionRecords = await this.adminforth.resource(this.junctionResource.resourceId).list([Filters.EQ(this.linkedColumnNameInJunctionResource, recordId)]);
        for(const jr of existingJunctionRecords) {
          await this.junctionWriter(adminUser, jr).delete(encodeRecordId(this.junctionResource, jr));
        }
        return { ok: true };
      });
    }
  }
  
  validateConfigAfterDiscover(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    // optional method where you can safely check field types after database discovery was performed
  }

  instanceUniqueRepresentation(pluginOptions: any) : string {
    // optional method to return unique string representation of plugin instance. 
    // Needed if plugin can have multiple instances on one resource 
    return pluginOptions.linkedResourceId;
  }

  setupEndpoints(server: IHttpServer) {
    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/get-junctionResource-records`,
      agent: { hiddenFromAgents: true },
      request_schema: getJunctionRecordsBodySchema,
      handler: async ({ body, adminUser, response }) => {
        const data = body as z.infer<typeof getJunctionRecordsBodySchema>;
        const { recordId } = data;
        if (recordId === undefined || recordId === null || recordId === '') {
          return { ok: true, data: [] };
        }
        // links are shown only for a record the user can open; a missing or hidden one gets the same answer to not leak which exist
        const pkName = this.resourceConfig.columns.find(c => c.primaryKey)!.name;
        const visibleRecord = await this.adminforth.resource(this.resourceConfig.resourceId)
          .asUser(adminUser).get(Filters.EQ(pkName, recordId)).catch(() => null);
        if (!visibleRecord) {
          response.setStatus(403);
          return { ok: false, error: 'You do not have permission to view this record' };
        }
        const junctionRecords = await this.getJunctionRecords(recordId);
        const dataToReturn = [];
        const linkedResourceConfig = this.adminforth.config.resources.find(r => r.resourceId === this.options.linkedResourceId);
        if (!linkedResourceConfig) {
          throw new Error(`Linked resource not found: ${this.options.linkedResourceId}`);
        }
        const linkedPkColumn = linkedResourceConfig.columns.find(c => c.primaryKey);
        if (!linkedPkColumn) {
          throw new Error(`Linked resource ${this.options.linkedResourceId} has no primary key`);
        }
        const linkedOperationalResource = this.adminforth.resource(this.options.linkedResourceId);
        for(const jr of junctionRecords) {
          const linkedId = jr[this.linkedColumnNameInJunctionResource];
          const linkedRecord = await linkedOperationalResource.get([Filters.EQ(linkedPkColumn.name, linkedId)]);
          if (!linkedRecord) continue;
          dataToReturn.push(
            (linkedOperationalResource as any).resourceConfig.recordLabel ? {
              label: (linkedOperationalResource as any).resourceConfig.recordLabel(linkedRecord),
              value: linkedRecord[linkedPkColumn.name]
            } : {
              label: linkedRecord[linkedPkColumn.name],
              value: linkedRecord[linkedPkColumn.name]
            }
          );
        }
        const { allowedActions } = await interpretResource(adminUser!, linkedResourceConfig, {}, ActionCheckSource.DisplayButtons, this.adminforth);
        return { ok: true, data: dataToReturn, canShowLinked: allowedActions.show === true };
      }
    });
  }

}
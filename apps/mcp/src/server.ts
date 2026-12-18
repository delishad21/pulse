import { McpServer } from "@modelcontextprotocol/server";
import { PulseApiClient, PulseApiError, type CreateProjectInput, type CreateTaskInput, type Task, type UpdateTaskInput } from "@pulse/api-client";
import { sortTasksForView } from "@pulse/domain";
import { z } from "zod";

export type PulseMcpApi = Pick<PulseApiClient,
  "getToday"|"getInbox"|"searchTasks"|"createTask"|"updateTask"|"completeTask"|"rescheduleTask"|"getTask"|"getUpcoming"|"getOverdue"|"reopenTask"|"cancelTask"|"moveTask"|"bulkComplete"|"bulkReschedule"|"bulkMove"|"listProjects"|"createProject"|"listTags"|"setTaskLabels"|"listReminders"|"createReminder"|"updateReminder"|"deleteReminder"|"createComment"|"getTaskHistory"
>;

const prioritySchema=z.enum(["none","low","medium","high","urgent"]);
const dateOnlySchema=z.string().regex(/^\d{4}-\d{2}-\d{2}$/,"Use YYYY-MM-DD");
const instantSchema=z.string().datetime({offset:true});
const reminderSchema=z.object({remindAt:instantSchema,channel:z.string().min(1).max(50).optional()});
const taskFields=z.object({
  title:z.string().trim().min(1),description:z.string().nullable().optional(),location:z.string().max(500).nullable().optional(),priority:prioritySchema.optional(),
  startAt:instantSchema.nullable().optional(),endAt:instantSchema.nullable().optional(),dueDate:dateOnlySchema.nullable().optional(),dueAt:instantSchema.nullable().optional(),
  recurrenceRule:z.string().nullable().optional(),projectId:z.string().nullable().optional(),parentTaskId:z.string().nullable().optional(),sortOrder:z.number().int().optional(),tagIds:z.array(z.string()).optional(),reminders:z.array(reminderSchema).max(20).optional(),
});
const createTaskSchema=taskFields;
const updateTaskSchema=taskFields.partial().extend({id:z.string().min(1)});
const taskIdSchema=z.object({id:z.string().min(1)});
const moveTaskSchema=taskIdSchema.extend({projectId:z.string().nullable()});
const bulkIdsSchema=z.object({ids:z.array(z.string().min(1)).min(1).max(1000)});
const bulkMoveSchema=bulkIdsSchema.extend({projectId:z.string().nullable()});
const bulkRescheduleSchema=bulkIdsSchema.extend({startAt:instantSchema.nullable().optional(),endAt:instantSchema.nullable().optional(),dueDate:dateOnlySchema.nullable().optional(),dueAt:instantSchema.nullable().optional()});
const rescheduleTaskSchema=z.object({id:z.string().min(1),startAt:instantSchema.nullable().optional(),endAt:instantSchema.nullable().optional(),dueDate:dateOnlySchema.nullable().optional(),dueAt:instantSchema.nullable().optional(),recurrenceRule:z.string().nullable().optional(),reminders:z.array(reminderSchema).max(20).optional()});
const createProjectSchema=z.object({name:z.string().trim().min(1).max(200),description:z.string().max(5000).nullable().optional(),color:z.string().max(50).nullable().optional(),icon:z.string().max(50).nullable().optional()});
const commentSchema=taskIdSchema.extend({body:z.string().trim().min(1).max(10000)});
const labelsSchema=taskIdSchema.extend({tagIds:z.array(z.string()).max(100)});
const reminderIdSchema=z.object({reminderId:z.string().min(1)});
type Structured=Record<string,unknown>;

// One minified text copy only: Hermes hands both `content` and `structuredContent` to the model.
function success(data:Structured){return{content:[{type:"text" as const,text:JSON.stringify(data)}]};}
function failure(error:unknown){const message=error instanceof Error?error.message:"Unknown Pulse MCP error";const code=error instanceof PulseApiError?error.code:"MCP_TOOL_ERROR";return{isError:true,content:[{type:"text" as const,text:`${code}: ${message}`}]};}
async function run(action:()=>Promise<Structured>){try{return success(await action());}catch(error){return failure(error);}}
const tasksResult=(tasks:Task[]):Structured=>({tasks});

const DEFAULT_LIST_LIMIT=50;
const listLimitSchema=z.number().int().min(1).max(200).optional().describe(`Maximum tasks to return, soonest first (default ${DEFAULT_LIST_LIMIT}). "more" counts the ones left out.`);
const COMPACT_NOTE="Returns a compact list: id, title, and only the set fields among status (when not open), priority (when not none), start/end/due (UTC instants; due may be a date-only YYYY-MM-DD), project name, labels, location, recurrence rule, pending reminder times, and notes:true when the task has a description. Call get_task for full details.";
const instant=(value:string)=>value.replace(/\.000Z$/,"Z");
type CompactTask={id:string;title:string;status?:string;priority?:string;start?:string;end?:string;due?:string;project?:string;labels?:string[];location?:string;recurrence?:string;reminders?:string[];notes?:true};
function compactTask(task:Task,projectNames:Map<string,string>):CompactTask{
  const compact:CompactTask={id:task.id,title:task.title};
  if(task.status!=="open")compact.status=task.status;
  if(task.priority!=="none")compact.priority=task.priority;
  if(task.startAt)compact.start=instant(task.startAt);
  if(task.endAt)compact.end=instant(task.endAt);
  if(task.due.at)compact.due=instant(task.due.at);else if(task.due.date)compact.due=task.due.date;
  if(task.projectId)compact.project=projectNames.get(task.projectId)??task.projectId;
  if(task.tags.length)compact.labels=task.tags.map(tag=>tag.name);
  if(task.location)compact.location=task.location;
  if(task.recurrenceRule)compact.recurrence=task.recurrenceRule;
  const pending=task.reminders.filter(r=>r.status==="pending"&&!r.deletedAt).map(r=>instant(r.remindAt));
  if(pending.length)compact.reminders=pending;
  if(task.description?.trim())compact.notes=true;
  return compact;
}
async function compactTasksResult(api:PulseMcpApi,tasks:Task[],limit?:number):Promise<Structured>{
  const shown=limit===undefined?tasks:sortTasksForView(tasks,"upcoming").slice(0,limit);
  const projectNames=new Map<string,string>();
  if(shown.some(task=>task.projectId))for(const project of await api.listProjects())projectNames.set(project.id,project.name);
  const result:Structured={tasks:shown.map(task=>compactTask(task,projectNames))};
  if(shown.length<tasks.length)result.more=tasks.length-shown.length;
  return result;
}

export function createPulseMcpServer(api:PulseMcpApi):McpServer{
  const server=new McpServer({name:"pulse",version:"0.2.0"});
  server.registerTool("get_today",{description:`Get tasks scheduled/due today. Set includeCompleted=true when the user asks to see completed tasks too. ${COMPACT_NOTE}`,inputSchema:z.object({includeCompleted:z.boolean().optional(),limit:listLimitSchema}),annotations:{readOnlyHint:true}},async({includeCompleted,limit})=>run(async()=>compactTasksResult(api,await api.getToday(includeCompleted??false),limit??DEFAULT_LIST_LIMIT)));
  server.registerTool("get_inbox",{description:`Get inbox tasks. Set includeCompleted=true when requested. ${COMPACT_NOTE}`,inputSchema:z.object({includeCompleted:z.boolean().optional()}),annotations:{readOnlyHint:true}},async({includeCompleted})=>run(async()=>compactTasksResult(api,await api.getInbox(includeCompleted??false))));
  server.registerTool("search_tasks",{description:`Search Pulse tasks by text. ${COMPACT_NOTE}`,inputSchema:z.object({query:z.string().trim().min(1)}),annotations:{readOnlyHint:true}},async({query})=>run(async()=>compactTasksResult(api,await api.searchTasks(query))));
  server.registerTool("create_task",{description:"Create a fully structured Pulse task. Interpret the user's natural language yourself before calling this tool. Use startAt/endAt for a scheduled time window, dueDate/dueAt only for a deadline, projectId for a project, tagIds for labels, location for the task place, priority none/low/medium/high/urgent, reminders for zero or more reminder instants, and recurrenceRule for recurring tasks. Date-only deadlines must use dueDate.",inputSchema:createTaskSchema},async(input)=>run(async()=>({task:await api.createTask(input as CreateTaskInput)})));
  server.registerTool("update_task",{description:"Update any structured task fields. Do not pass fields the user did not ask to change.",inputSchema:updateTaskSchema},async({id,...input})=>run(async()=>({task:await api.updateTask(id,input as UpdateTaskInput)})));
  server.registerTool("complete_task",{description:"Complete a task. For recurring tasks Pulse automatically creates the next anchored occurrence and skips already-missed occurrences.",inputSchema:taskIdSchema},async({id})=>run(async()=>({task:await api.completeTask(id)})));
  server.registerTool("reschedule_task",{description:"Change schedule start/end, deadline, recurrence, or the complete reminder set for a task.",inputSchema:rescheduleTaskSchema},async({id,...input})=>run(async()=>({task:await api.rescheduleTask(id,input)})));
  server.registerTool("get_task",{description:"Get one Pulse task by id, including labels and all reminders.",inputSchema:taskIdSchema,annotations:{readOnlyHint:true}},async({id})=>run(async()=>({task:await api.getTask(id)})));
  server.registerTool("get_upcoming",{description:`Get upcoming tasks (after today), soonest first. Pass days to cover only the next N days (days=1 is tomorrow, days=7 the coming week). Set includeCompleted=true when requested. ${COMPACT_NOTE}`,inputSchema:z.object({includeCompleted:z.boolean().optional(),days:z.number().int().min(1).max(366).optional().describe("Only tasks from tomorrow through today + days, in the user's timezone."),limit:listLimitSchema}),annotations:{readOnlyHint:true}},async({includeCompleted,days,limit})=>run(async()=>compactTasksResult(api,await api.getUpcoming(includeCompleted??false,days),limit??DEFAULT_LIST_LIMIT)));
  server.registerTool("get_overdue",{description:`Get overdue open Pulse tasks. ${COMPACT_NOTE}`,inputSchema:z.object({}),annotations:{readOnlyHint:true}},async()=>run(async()=>compactTasksResult(api,await api.getOverdue())));
  server.registerTool("reopen_task",{description:"Reopen a completed Pulse task.",inputSchema:taskIdSchema},async({id})=>run(async()=>({task:await api.reopenTask(id)})));
  server.registerTool("cancel_task",{description:"Cancel a Pulse task without hard deleting it.",inputSchema:taskIdSchema},async({id})=>run(async()=>({task:await api.cancelTask(id)})));
  server.registerTool("move_task",{description:"Move a Pulse task to a project or Inbox (projectId=null).",inputSchema:moveTaskSchema},async({id,projectId})=>run(async()=>({task:await api.moveTask(id,{projectId})})));
  server.registerTool("bulk_complete_tasks",{description:"Complete multiple tasks as one logical operation.",inputSchema:bulkIdsSchema},async({ids})=>run(async()=>tasksResult(await api.bulkComplete({ids}))));
  server.registerTool("bulk_reschedule_tasks",{description:"Change schedule/deadline fields on multiple tasks.",inputSchema:bulkRescheduleSchema},async({ids,...schedule})=>run(async()=>tasksResult(await api.bulkReschedule({ids,...schedule}))));
  server.registerTool("bulk_move_tasks",{description:"Move multiple tasks to a project or Inbox.",inputSchema:bulkMoveSchema},async({ids,projectId})=>run(async()=>tasksResult(await api.bulkMove({ids,projectId}))));
  server.registerTool("create_project",{description:"Create a Pulse project. Use name for the project title and optionally provide a description, color, or icon.",inputSchema:createProjectSchema},async(input)=>run(async()=>({project:await api.createProject(input as CreateProjectInput)})));
  server.registerTool("get_projects",{description:"List Pulse projects so project names can be resolved to projectId.",inputSchema:z.object({}),annotations:{readOnlyHint:true}},async()=>run(async()=>({projects:await api.listProjects()})));
  server.registerTool("get_labels",{description:"List Pulse labels so @label names can be resolved to tagIds.",inputSchema:z.object({}),annotations:{readOnlyHint:true}},async()=>run(async()=>({labels:await api.listTags()})));
  server.registerTool("set_task_labels",{description:"Replace the labels on a task with the supplied tagIds.",inputSchema:labelsSchema},async({id,tagIds})=>run(async()=>({task:await api.setTaskLabels(id,tagIds)})));
  server.registerTool("get_task_reminders",{description:"List every reminder attached to a task.",inputSchema:taskIdSchema,annotations:{readOnlyHint:true}},async({id})=>run(async()=>({reminders:await api.listReminders(id)})));
  server.registerTool("add_task_reminder",{description:"Add one reminder to a task. The default channel is Hermes Telegram.",inputSchema:taskIdSchema.merge(reminderSchema)},async({id,remindAt,channel})=>run(async()=>({reminder:await api.createReminder(id,{remindAt,channel})})));
  server.registerTool("update_task_reminder",{description:"Change an existing reminder.",inputSchema:reminderIdSchema.extend({remindAt:instantSchema.optional(),channel:z.string().min(1).max(50).optional(),status:z.string().optional()})},async({reminderId,...input})=>run(async()=>({reminder:await api.updateReminder(reminderId,input)})));
  server.registerTool("delete_task_reminder",{description:"Remove an existing reminder.",inputSchema:reminderIdSchema},async({reminderId})=>run(async()=>{await api.deleteReminder(reminderId);return{deleted:true};}));
  server.registerTool("add_comment",{description:"Add a comment to a Pulse task.",inputSchema:commentSchema},async({id,body})=>run(async()=>({comment:await api.createComment(id,{body})})));
  server.registerTool("get_task_activity",{description:"Get activity history for a Pulse task.",inputSchema:taskIdSchema,annotations:{readOnlyHint:true}},async({id})=>run(async()=>({events:await api.getTaskHistory(id)})));
  return server;
}

export function createDefaultPulseApi(apiToken:string):PulseApiClient{const baseUrl=process.env.PULSE_API_BASE_URL??"http://127.0.0.1:4000";return new PulseApiClient({baseUrl,getAccessToken:async()=>apiToken});}

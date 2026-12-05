import { writeFileSync } from 'node:fs'

export default class PilotProjects {
  onBegin(config) {
    const projects = config.projects.map(project => ({
      name: project.name,
      engine: project.use.browserName ?? project.use.defaultBrowserType,
    }))
    writeFileSync(process.env.PILOT_PROJECT_METADATA, JSON.stringify(projects))
  }
}

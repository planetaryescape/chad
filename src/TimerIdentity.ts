export const timerPrefix = (machineId: string, plugin: string) =>
  `${encodeURIComponent(machineId)}/${encodeURIComponent(plugin)}/`

export const timerId = (machineId: string, plugin: string, name: string) =>
  `${timerPrefix(machineId, plugin)}${encodeURIComponent(name)}`

export const parseTimerId = (value: string) => {
  const parts = value.split("/")
  if (parts.length !== 3) return null
  const [machine, capability, timer] = parts
  if (machine === undefined || capability === undefined || timer === undefined)
    return null
  try {
    const machineId = decodeURIComponent(machine)
    const plugin = decodeURIComponent(capability)
    const name = decodeURIComponent(timer)
    if (
      machineId === "" ||
      plugin === "" ||
      name === "" ||
      timerId(machineId, plugin, name) !== value
    )
      return null
    return { machineId, plugin, name }
  } catch {
    return null
  }
}

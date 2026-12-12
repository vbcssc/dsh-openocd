/**
 * 同一时刻只允许一个 OpenOCD 进程占用调试器。
 *
 * J-Link 是独占设备，第二个进程会拿到 LIBUSB_ERROR_BUSY 或者干脆挂住。工具层
 * 串行化之后，「板子为什么突然连不上」就只剩一个原因可查：有手起的进程还在跑。
 *
 * @module dsh-openocd/src/queue
 */

/**
 * 造一条串行队列。
 * @returns {{run: function(Function): Promise<any>, pending: function(): number}} 队列。
 */
export function createSerialQueue() {
  let tail = Promise.resolve()
  let pending = 0
  return {
    run(task) {
      pending += 1
      const started = tail.then(() => task())
      // 队尾永远是一条"已结算"的链，前一个任务失败不能堵住后一个。
      tail = started.then(() => undefined, () => undefined)
      return started.finally(() => { pending -= 1 })
    },
    pending: () => pending,
  }
}

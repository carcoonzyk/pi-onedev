/** 用法错误：命令层据此打印用法并以"响亮报错"结束（未知参数不静默忽略）。 */
export class DoctorUsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DoctorUsageError";
	}
}

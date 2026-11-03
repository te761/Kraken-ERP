import { registerModels } from '../core/registry';
import { companyModel, roleModel, sequenceModel, userModel } from './base';
import { partnerBankModel, partnerModel } from './contacts';
import { departmentModel, employeeModel } from './hr';
import { productCategoryModel, productModel, uomModel } from './products';

/** Reihenfolge = Reihenfolge im Menü. Neue Module hier eintragen. */
export function registerAllModels() {
  registerModels([
    partnerModel,
    partnerBankModel,
    employeeModel,
    departmentModel,
    productModel,
    productCategoryModel,
    uomModel,
    companyModel,
    userModel,
    roleModel,
    sequenceModel,
  ]);
}
